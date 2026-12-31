require('./instrument');
const Sentry = require('@sentry/node');
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const OpenAI = require('openai');
const multer = require('multer');
const { getAuth } = require('firebase-admin/auth');

// Configuración de Multer para recibir adjuntos en memoria
const upload = multer({ 
    storage: multer.memoryStorage(), 
    limits: { fileSize: 15 * 1024 * 1024 } 
});

// Módulos CAJ: Base de Datos Firebase, Procesador de Documentos y Motor Jurídico
const { 
    guardarCaso, 
    listarCasos, 
    actualizarCaso,
    actualizarDictamenYEscrito, 
    guardarPostulante, 
    listarPostulantes, 
    buscarPostulantePorTelefono,
    validarAccesoPostulante,
    db: dbFirestore,
    storageBucket
} = require('./firebase_caj');

const { obtenerPerfilUsuario } = require('./usuarios_auth_caj');
const { generarInformeJuridico, confeccionarEscritoJudicial, confeccionarEscritoDual } = require('./motor_caj');
const { analizarDocumento, guardarDocumentoEnCaso } = require('./procesador_documentos');
const { guardarDocumentoCAJ } = require('./procesar_documentos_caj');
const { obtenerTextoModelo } = require('./biblioteca_modelos_caj');
const { extraerTextoDesdeBuffer } = require('./validar_modelos_caj');
const {
    iniciarSesion,
    obtenerEstadoSesion,
    desconectarSesion,
    enviarMensaje,
    activarIAEnChat,
    obtenerOCrearControl,
    detenerTodasLasSesiones
} = require('./whatsapp_caj');

// Importar los bancos estáticos de Alucilex
const bancoPreguntasAlucilex = require('./banco_preguntas.js');
const bancoArticulosAlucilex = require('./banco_articulos.js');

const app = express();
app.use(cors());
app.use(express.json());

// ============================================
// CAJ - VERIFICACION FIREBASE AUTHENTICATION
// ============================================

async function verificarIdentidadFirebase(req, res, next) {
    try {
        const authorization = req.headers.authorization || '';

        if (!authorization.startsWith('Bearer ')) {
            return res.status(401).json({
                ok: false,
                error: 'Token de autenticacion requerido'
            });
        }

        const token = authorization.slice(7).trim();

        if (!token) {
            return res.status(401).json({
                ok: false,
                error: 'Token vacio'
            });
        }

        const usuario = await getAuth().verifyIdToken(token, true);

        req.usuarioFirebase = {
            uid: usuario.uid,
            email: usuario.email || ''
        };

        next();

    } catch (error) {
        console.error('[CAJ AUTH] Token rechazado:', error.code || error.message);

        return res.status(401).json({
            ok: false,
            error: 'Autenticacion invalida o expirada'
        });
    }
}
// ============================================
// CAJ - PRUEBA DE IDENTIDAD FIREBASE
// ============================================

app.get('/api/caj/auth/verificar', verificarIdentidadFirebase, (req, res) => {
    res.json({
        ok: true,
        autenticado: true,
        uid: req.usuarioFirebase.uid
    });
});

app.get('/api/caj/auth/perfil', verificarIdentidadFirebase, async (req, res) => {
    try {
        const perfil = await obtenerPerfilUsuario(req.usuarioFirebase.uid);

        if (!perfil || perfil.activo !== true) {
            return res.status(403).json({
                ok: false,
                error: 'Perfil inexistente o inactivo'
            });
        }

        const roles = Array.isArray(perfil.roles)
            ? perfil.roles.filter(rol =>
                ['coordinador', 'asesor'].includes(rol)
              )
            : [];

        if (roles.length === 0) {
            return res.status(403).json({
                ok: false,
                error: 'Usuario sin roles autorizados'
            });
        }

        return res.json({
            ok: true,
            usuario: {
                uid: req.usuarioFirebase.uid,
                nombre: perfil.nombre || '',
                roles,
                sessionIdWhatsApp: perfil.sessionIdWhatsApp || null
            }
        });

    } catch (error) {
        console.error('[CAJ AUTH PERFIL]', error.message);
        return res.status(500).json({
            ok: false,
            error: 'Error al consultar identidad'
        });
    }
});

// Servir únicamente archivos públicos conocidos; nunca credenciales ni sesiones.
const archivosPublicos = new Set([
    '/alucilex.html',
    '/caj_dashboard.html',
    '/escrituras.html',
    '/motor_escrituras.js',
    '/privacidad.html',
    '/firebase_auth_caj.js',
    '/editor_judicial_caj.html',
    '/mammoth_editor_caj.min.js'
]);
app.use((req, res, next) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && archivosPublicos.has(req.path)) {
        return res.sendFile(path.join(__dirname, req.path.slice(1)));
    }
    next();
});

// === MARCAPASOS: REGISTRO DE PING EN RENDER ===
app.get('/', (req, res) => {
    console.log('💓 [MARCAPASOS] Latido recibido desde Google. Servidor 100% despierto.');
    res.status(200).send('OK');
});

app.get('/ping', (req, res) => {
    res.status(200).send('OK');
});

// Etapa de pruebas: el control QR solo se admite desde el computador del servidor o entorno autorizado.
app.use('/api/caj/whatsapp/qr', (req, res, next) => {
    const ip = req.socket.remoteAddress;
    if (process.env.ALLOW_REMOTE_QR !== 'true' && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)) {
        return res.status(403).json({ ok: false, error: 'QR en prueba local. Falta habilitar acceso remoto autenticado.' });
    }
    next();
});

let supabase = null;
if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    try {
        supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
        app.set('supabase', supabase);
    } catch (e) {
        console.warn('⚠️ Supabase omitido:', e.message);
    }
}

// Cliente OpenRouter con headers requeridos para activar la IA en producción
const openai = new OpenAI({ 
    apiKey: process.env.OPENROUTER_API_KEY || 'sk-or-v1-placeholder', 
    baseURL: 'https://openrouter.ai/api/v1',
    defaultHeaders: {
        'HTTP-Referer': process.env.RENDER_EXTERNAL_URL || 'https://alucilex.onrender.com',
        'X-Title': 'Alucilex - Consultor Juridico y CAJ'
    }
});

const cacheRespuestas = new Map();
const cacheEmbeddings = new Map();
const conversaciones = new Map();
const TTL_RESPUESTA = 3600000;
const MAX_HISTORIAL = 10;

// ========== DICCIONARIO DE ORO ==========
const diccionarioOro = {
    "ley": 1, "costumbre": 2, "renuncia de los derechos": 12, "efectos territoriales": 14,
    "interpretacion de la ley": 19, "dolo": 44, "culpa": 44, "fuerza mayor": 45,
    "caso fortuito": 45, "cauciones": 46, "presunciones": 47, "persona natural": 55,
    "domicilio civil": 59, "pluralidad de domicilios": 67, "nasciturus": 74,
    "existencia legal": 74, "presuncion de concepcion": 76, "muerte presunta": 80,
    "esponsales": 98, "matrimonio": 102, "sociedad conyugal": 135, "bienes familiares": 141,
    "patrimonio reservado": 150, "separacion total de bienes": 152, "filiacion": 186,
    "patria potestad": 243, "estado civil": 304, "derecho de alimentos": 321,
    "tutelas": 338, "curadurias": 338, "persona juridica": 545, "bienes corporales": 565,
    "bienes muebles": 567, "bienes inmuebles": 568, "muebles por anticipacion": 571,
    "cosas incorporales": 576, "derechos reales": 577, "derechos personales": 578,
    "creditos": 578, "dominio": 582, "propiedad": 582, "modos de adquirir el dominio": 588,
    "ocupacion": 606, "accesion": 643, "tradicion": 670, "reserva de dominio": 680,
    "inscripcion conservatoria": 686, "posesion": 700, "posesion regular": 702,
    "buena fe subjetiva": 706, "posesion irregular": 708, "posesion violenta": 710,
    "posesion clandestina": 713, "mero tenedor": 714, "mera tenencia": 714,
    "fideicomiso": 733, "propiedad fiduciaria": 733, "usufructo": 764,
    "derecho de uso": 811, "derecho de habitacion": 811, "servidumbre": 820,
    "posesion efectiva": 877, "accion reivindicatoria": 889, "acciones posesorias": 916,
    "denuncia de obra nueva": 930, "accion de obra ruinosa": 932,
    "sucesion por causa de muerte": 951, "asignaciones por causa de muerte": 953,
    "apertura de la sucesion": 955, "delacion": 956, "indignidad": 968,
    "sucesion intestada": 980, "derecho de representacion": 984, "testamento": 999,
    "asignaciones forzosas": 1167, "cuarta de mejoras": 1184, "acervos imaginarios": 1185,
    "desheredamiento": 1207, "lesion en la aceptacion de herencia": 1234,
    "herencia yacente": 1241, "beneficio de inventario": 1247, "albacea": 1270,
    "particion": 1317, "lesion en la particion": 1348, "beneficio de separacion": 1378,
    "fuentes de las obligaciones": 1437, "contrato": 1438, "convencion": 1438,
    "elementos del contrato": 1444, "capacidad": 1445, "representacion": 1448,
    "estipulacion a favor de otro": 1449, "promesa de hecho ajeno": 1450,
    "vicios del consentimiento": 1451, "error": 1452, "error de hecho": 1453,
    "error obstaculo": 1453, "error sustancial": 1454, "error en calidades accidentales": 1454,
    "error en la persona": 1455, "fuerza": 1456, "fuerza moral": 1456,
    "fuerza por tercero": 1457, "dolo determinante": 1458, "presuncion de dolo": 1459,
    "objeto": 1460, "cosa futura": 1461, "objeto ilicito": 1464,
    "condonacion de dolo futuro": 1465, "contratos prohibidos por ley": 1466,
    "causa": 1467, "causa ilicita": 1467, "obligaciones naturales": 1470,
    "obligaciones condicionales": 1473, "condicion resolutoria tacita": 1489,
    "obligaciones a plazo": 1494, "obligaciones de genero": 1508,
    "obligaciones solidarias": 1511, "solidaridad pasiva": 1511, "clausula penal": 1535,
    "clausula penal enorme": 1544, "fuerza obligatoria": 1545,
    "ley para los contratantes": 1545, "ejecucion de buena fe": 1546,
    "obligacion de entregar": 1548, "mora": 1551, "excepcion de contrato no cumplido": 1552,
    "obligaciones de hacer": 1553, "promesa": 1554, "obligaciones de no hacer": 1555,
    "indemnizacion de perjuicios": 1556, "intereses moratorios": 1559,
    "interpretacion de los contratos": 1560, "resciliacion": 1567, "mutuo disenso": 1567,
    "pago efectivo": 1568, "imputacion del pago": 1595, "pago por consignacion": 1599,
    "pago con subrogacion": 1608, "subrogacion legal": 1610, "beneficio de competencia": 1625,
    "novacion": 1628, "remision": 1652, "compensacion": 1655, "confusion": 1665,
    "perdida de la cosa que se debe": 1670, "nulidad absoluta": 1681, "nulidad relativa": 1681,
    "carga de la prueba": 1698, "instrumento publico": 1699, "simulacion": 1707,
    "contraescrituras": 1707, "regimenes patrimoniales": 1715, "capitulaciones matrimoniales": 1715,
    "haber de la sociedad conyugal": 1725, "donaciones remuneratorias": 1738,
    "presuncion de dominio de la sociedad conyugal": 1739, "participacion en los gananciales": 1792,
    "compraventa": 1793, "arras": 1803, "venta de cosa ajena": 1815,
    "venta con relacion a la cabida": 1831, "saneamiento de la eviccion": 1837,
    "eviccion parcial": 1854, "vicios redhibitorios": 1857, "accion estimatoria": 1868,
    "quanti minoris": 1868, "pacto comisorio": 1877, "pacto comisorio calificado": 1879,
    "pacto de retroventa": 1881, "pacto de retracto": 1886, "lesion enorme": 1889,
    "lesion enorme en la permuta": 1900, "cesion de derechos": 1901,
    "cesion de derecho de herencia": 1909, "arrendamiento": 1915,
    "arrendamiento de transporte": 2013, "sociedad": 2053, "mandato": 2116,
    "delegacion del mandato": 2135, "comodato": 2174, "prestamo de uso": 2174,
    "action de precario": 2195, "mutuo": 2196, "prestamo de consumo": 2196,
    "deposito": 2211, "deposito propiamente dicho": 2215, "secuestro": 2249,
    "renta vitalicia": 2259, "juego y apuesta": 2264, "censo vitalicio": 2279,
    "cuasicontratos": 2284, "agencia oficiosa": 2286, "pago de lo no debido": 2295,
    "comunidad": 2304, "responsabilidad extracontractual": 2314,
    "solidaridad extracontractual": 2317, "capacidad extracontractual": 2319,
    "responsabilidad por el hecho ajeno": 2320, "ruina de edificio": 2323,
    "presuncion de culpabilidad": 2329, "exposicion imprudente al daño": 2330,
    "fianza": 2336, "accion de reembolso": 2370, "prenda": 2384, "hipoteca": 2407,
    "hipoteca de cuota": 2417, "hipoteca sobre bienes futuros": 2419, "transaccion": 2446,
    "derecho de prenda general": 2465, "accion oblicua": 2466, "accion pauliana": 2468,
    "accion revocatoria": 2468, "prelacion de creditos": 2469, "prescripcion": 2492
};

function hashTexto(texto) {
    return crypto.createHash('sha256').update(texto).digest('hex');
}

function buscarEnDiccionario(texto) {
    const textoNormalizado = texto.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const clavesOrdenadas = Object.keys(diccionarioOro).sort((a, b) => b.length - a.length);
    for (const concepto of clavesOrdenadas) {
        const articulo = diccionarioOro[concepto];
        const regex = new RegExp(`\\b${concepto.replace(/\\s+/g, '\\s+')}\\b`, 'i');
        if (regex.test(textoNormalizado)) return articulo;
    }
    return null;
}

// ============================================================
// CONSULTOR JURÍDICO CIVIL (Alucilex Core)
// ============================================================

app.post('/api/consultar', async (req, res) => {
    const { pregunta, sessionId } = req.body;
    if (!pregunta) return res.status(400).json({ error: "Pregunta vacía" });

    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
    });

    try {
        const systemPrompt = "Eres Alucilex, Catedrático Titular de Derecho Civil en Chile. Responde con rigor doctrinal magistral.";
        const stream = await openai.chat.completions.create({
            model: "deepseek/deepseek-chat",
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: pregunta }
            ],
            temperature: 0.6,
            max_tokens: 4000,
            stream: true,
        });

        for await (const chunk of stream) {
            const content = chunk.choices[0]?.delta?.content || "";
            res.write(`data: ${JSON.stringify({ content })}\n\n`);
        }
    } catch (err) {
        res.write(`data: ${JSON.stringify({ content: "\n\n❌ Error al conectar con el motor Alucilex." })}\n\n`);
    }

    res.write('data: [DONE]\n\n');
    res.end();
});

app.post('/api/quiz/generar', async (req, res) => {
    try {
        const total = bancoPreguntasAlucilex.length;
        const index = Math.floor(Math.random() * total);
        const pData = bancoPreguntasAlucilex[index];
        const aData = bancoArticulosAlucilex[0] || {};

        res.json({
            articulo: aData,
            pregunta: pData.pregunta,
            opciones: pData.opciones,
            correcta: pData.correcta,
            explicacion: pData.explicacion,
            total
        });
    } catch (error) {
        res.status(500).json({ error: 'Error interno en quiz.' });
    }
});

// Enrutador de escrituras públicas
try {
    const escriturasRouter = require('./escrituras.js');
    app.use('/api', escriturasRouter);
} catch (e) {
    console.log("Módulo escrituras omitido o cargado independientemente.");
}

// ============================================================
// CAJ_API_PROTEGIDA_V1
app.use('/api/caj', verificarIdentidadFirebase, async (req, res, next) => {
    try {
        const { obtenerPerfilUsuario, tieneRol } =
            require('./usuarios_auth_caj');

        const perfil = await obtenerPerfilUsuario(req.usuarioFirebase.uid);

        if (!perfil || perfil.activo !== true) {
            return res.status(403).json({
                ok: false,
                error: 'Perfil inactivo o no vinculado'
            });
        }

        if (!tieneRol(perfil, 'coordinador') &&
            !tieneRol(perfil, 'asesor')) {
            return res.status(403).json({
                ok: false,
                error: 'Sin permisos CAJ'
            });
        }

        req.perfilCAJ = perfil;

        // Acceso conservador mientras se implementa la
        // propiedad y colaboracion de expedientes por asesor.
        if (!tieneRol(perfil, 'coordinador') &&
            !((req.method === 'GET' && req.path === '/casos') ||
              (req.path === '/modelos' || req.path.startsWith('/modelos/')) ||
              (req.method === 'GET' && /^\/whatsapp\/qr\/estado\/[^/]+$/.test(req.path)) ||
              // CAJ_QR_ASESORES_73
              (req.method === 'POST' &&
               ['/whatsapp/qr/iniciar', '/whatsapp/qr/desconectar', '/whatsapp/enviar', '/whatsapp/ia/activar', '/whatsapp/ia/control'].includes(req.path)) ||
              (req.method === 'POST' && ['/nuevo', '/caso'].includes(req.path)) ||
              (['PUT', 'DELETE'].includes(req.method) && /^\/casos\/[^/]+(?:\/adjuntos\/[^/]+)?$/.test(req.path)) ||
              (req.method === 'POST' && /^\/(procesar|adjuntos)\/[^/]+$/.test(req.path)))) {
            return res.status(403).json({
                ok: false,
                error: 'Operacion pendiente de autorizacion individual'
            });
        }

        // No permitir operar sobre sesiones WhatsApp ajenas.
        if (req.path === '/whatsapp/qr/iniciar' ||
            req.path === '/whatsapp/qr/desconectar') {

            if (typeof req.body?.sessionId !== 'string' ||
                !req.body.sessionId.trim()) {
                return res.status(400).json({
                    ok: false,
                    error: 'Debe indicar su sesion WhatsApp'
                });
            }
        }
        if (req.path.startsWith('/whatsapp/')) {
            const solicitada =
                req.body?.sessionId ||
                req.params?.sessionId ||
                (req.path.startsWith('/whatsapp/qr/estado/')
                    ? decodeURIComponent(
                        req.path.slice('/whatsapp/qr/estado/'.length)
                      )
                    : perfil.sessionIdWhatsApp);

            if (!perfil.sessionIdWhatsApp ||
                solicitada !== perfil.sessionIdWhatsApp) {
                return res.status(403).json({
                    ok: false,
                    error: 'Sesion WhatsApp no autorizada'
                });
            }
        }

        next();
    } catch (error) {
        console.error('[CAJ SEGURIDAD]', error.message);
        return res.status(503).json({
            ok: false,
            error: 'No fue posible verificar los permisos'
        });
    }
});

app.use('/api/caj/modelos', require('./rutas_modelos_caj'));

// RUTAS MESA DE TRABAJO JURÍDICA CAJ (Firebase + OpenRouter)
// ============================================================

// CAJ_CONTROL_PROPIEDAD_2753
// Proteger operaciones individuales sobre expedientes.
app.use([
    '/api/caj/procesar/:id',
    '/api/caj/adjuntos/:id',
    '/api/caj/casos/:id'
], async (req, res, next) => {
    try {
        if (!req.usuarioFirebase?.uid) {
            return res.status(401).json({
                ok: false,
                error: 'Autenticacion requerida'
            });
        }

        const {
            puedeAdministrarExpediente
        } = require('./permisos_expedientes_caj');

        const id = req.params.id;

        if (!id || id.includes('/')) {
            return res.status(400).json({
                ok: false,
                error: 'Identificador invalido'
            });
        }

        const doc = await dbFirestore
            .collection('casos_caj')
            .doc(id)
            .get();

        if (!doc.exists) {
            return res.status(404).json({
                ok: false,
                error: 'Expediente no disponible'
            });
        }

        const caso = doc.data();

        if (!puedeAdministrarExpediente(
            caso,
            req.usuarioFirebase.uid
        )) {
            return res.status(404).json({
                ok: false,
                error: 'Expediente no disponible'
            });
        }

        // Los campos de autorizacion no pueden modificarse
        // a traves del formulario general del expediente.
        if (req.method === 'PUT') {
            const camposProtegidos = [
                'propietario_uid',
                'colaboradores_uids',
                'postulante_id',
                'firebase_uid'
            ];

            const cuerpo = req.body || {};

            if (camposProtegidos.some(campo =>
                Object.prototype.hasOwnProperty.call(cuerpo, campo)
            )) {
                return res.status(403).json({
                    ok: false,
                    error: 'No puede modificar campos de autorizacion'
                });
            }
        }

        next();

    } catch (error) {
        console.error(
            '[CAJ CONTROL PROPIEDAD]',
            error.message
        );

        return res.status(500).json({
            ok: false,
            error: 'No fue posible verificar el expediente'
        });
    }
});

// CAJ_PROTECCION_CREACION_2758
async function protegerCreacionCasoCAJ(req, res, next) {
    try {
        const uid = req.usuarioFirebase?.uid;

        if (!uid || !req.perfilCAJ) {
            return res.status(401).json({
                ok: false,
                error: 'Identidad CAJ requerida'
            });
        }

        const {
            normalizarRUT,
            normalizarTelefono
        } = require('./firebase_caj');

        const datos = req.body || {};

        const rut = normalizarRUT(
            datos.usuario_rut ||
            datos.rut ||
            datos.rut_titular ||
            datos.usuario?.rut
        );

        const telefono = normalizarTelefono(
            datos.telefono ||
            datos.telefono_contacto ||
            datos.usuario?.telefono
        );

        // No permitir que el cliente determine propiedad,
        // colaboradores o identificadores internos.
        const camposProhibidos = [
            'propietario_uid',
            'colaboradores_uids',
            'id_expediente_forzado'
        ];

        if (camposProhibidos.some(campo =>
            Object.prototype.hasOwnProperty.call(datos, campo)
        )) {
            return res.status(403).json({
                ok: false,
                error: 'Campos internos no autorizados'
            });
        }

        // CAJ_AISLAMIENTO_FINAL: la selección del documento y las colisiones
        // se verifican en guardarCaso mediante transaccion Firestore.
        req.body = {
            ...datos,
            propietario_uid: uid,
            postulante_id: req.perfilCAJ.postulante_id || 'sin_asignar'
        };

        next();

    } catch (error) {
        console.error('[CAJ CREACION]', error.message);

        return res.status(500).json({
            ok: false,
            error: 'Error verificando propiedad del expediente'
        });
    }
}

// 1. Obtener todos los casos
app.get('/api/caj/casos', async (req, res) => {
    try {
        // CAJ_AISLAMIENTO_2751
        const todos = await listarCasos();
        const { puedeAccederExpediente } =
            require('./permisos_expedientes_caj');

        const casos = todos.filter(caso =>
            puedeAccederExpediente(caso, req.usuarioFirebase.uid)
        );

        res.json({ ok: true, casos });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// 2. Ingresar nueva causa anclada al RUT maestro (y habilitar en lista IA si trae teléfono)
app.post('/api/caj/nuevo', protegerCreacionCasoCAJ, async (req, res) => {
    try {
        const resultado = await guardarCaso(req.body);
        const fono = req.body.telefono || req.body.telefono_contacto || req.body.usuario?.telefono;
        if (fono && req.body.activar_ia_whatsapp !== false) {
            await activarIAEnChat(req.perfilCAJ.sessionIdWhatsApp, fono, true, false).catch(() => {});
        }
        console.log(`✅ Causa procesada con éxito (ID: ${resultado.id})`);
        res.json({ ok: true, id: resultado.id, caso: resultado });
    } catch (error) {
        console.error('Error al crear causa:', error);
        res.status(500).json({ ok: false, error: error.message });
    }
});

// Alias compatible para creación
app.post('/api/caj/caso', protegerCreacionCasoCAJ, async (req, res) => {
    try {
        const resultado = await guardarCaso(req.body);
        const fono = req.body.telefono || req.body.telefono_contacto || req.body.usuario?.telefono;
        if (fono && req.body.activar_ia_whatsapp !== false) {
            await activarIAEnChat(req.perfilCAJ.sessionIdWhatsApp, fono, true, false).catch(() => {});
        }
        res.json({ ok: true, caso: resultado, id: resultado.id });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

function construirMuestraTextoMemoriaCAJ(texto, limiteTotal) {
    const limpio = String(texto || '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    if (limpio.length <= limiteTotal) {
        return limpio;
    }

    const inicioLen = Math.floor(limiteTotal * 0.45);
    const medioLen = Math.floor(limiteTotal * 0.15);
    const finalLen = limiteTotal - inicioLen - medioLen;
    const inicio = limpio.slice(0, inicioLen);
    const puntoMedio = Math.max(inicioLen, Math.floor((limpio.length - medioLen) / 2));
    const medio = limpio.slice(puntoMedio, puntoMedio + medioLen);
    const cierre = limpio.slice(limpio.length - finalLen);

    return `${inicio}\n\n[SEGMENTO INTERMEDIO OMITIDO EN MUESTRA]\n\n${medio}\n\n[ULTIMOS FOLIOS Y RESOLUCIONES MAS RECIENTES]\n\n${cierre}`;
}

async function hidratarDocumentosEnMemoriaCAJ(documentosOriginales) {
    if (!Array.isArray(documentosOriginales) || documentosOriginales.length === 0) {
        return [];
    }

    let ebooksLeidos = 0;
    let pruebasLeidas = 0;
    const resultado = [];

    for (const raw of documentosOriginales) {
        let d = raw;
        if (typeof raw === 'string' && raw.startsWith('{')) {
            try { d = JSON.parse(raw); } catch (_) { d = {}; }
        }
        const copia = d && typeof d === 'object' ? { ...d } : {};
        const nombre = String(copia.nombre_archivo || copia.nombreArchivo || copia.nombre || '').trim();
        const storagePath = String(copia.storage_path || '').trim();
        const textoActual = String(copia.texto_extraido || copia.textoExtraido || '').trim();

        let rol = String(copia.rol_documental || '').trim();
        if (!['expediente_ebook', 'prueba_documental', 'borrador_interno'].includes(rol)) {
            if (copia.es_ebook || /ebook|carpeta[_\s-]?judicial|expediente[_\s-]?completo/i.test(nombre)) {
                rol = 'expediente_ebook';
            } else if (/\b(minuta|borrador|plantilla|modelo|escrito_?caj|contestacion_?borrador)\b/i.test(nombre)) {
                rol = 'borrador_interno';
            } else {
                rol = 'prueba_documental';
            }
        }

        const esPdfODocx =
            /\.(pdf|docx)$/i.test(nombre) ||
            /\.(pdf|docx)$/i.test(storagePath) ||
            String(copia.mime_type || '').toLowerCase() === 'application/pdf' ||
            String(copia.mime_type || '').toLowerCase().includes('wordprocessingml');

        const debeLeerEbook = rol === 'expediente_ebook' && ebooksLeidos < 2;
        const debeLeerPrueba =
            rol === 'prueba_documental' &&
            copia.incluir_en_prueba !== false &&
            pruebasLeidas < 8 &&
            textoActual.length < 200;

        if (storageBucket && storagePath && esPdfODocx && (debeLeerEbook || debeLeerPrueba)) {
            try {
                const [buffer] = await storageBucket.file(storagePath).download();
                const nombreExtraccion = nombre || path.basename(storagePath);
                const extraccion = await extraerTextoDesdeBuffer(buffer, nombreExtraccion);
                const textoExtraido = String(extraccion?.texto || '').trim();
                if (textoExtraido) {
                    const limite = debeLeerEbook ? 36000 : 6000;
                    copia.texto_en_memoria = construirMuestraTextoMemoriaCAJ(textoExtraido, limite);
                    if (debeLeerEbook) {
                        ebooksLeidos += 1;
                    } else {
                        pruebasLeidas += 1;
                    }
                }
            } catch (errLectura) {
                console.warn(`⚠️ No se pudo hidratar en RAM '${nombre || storagePath}':`, errLectura.message);
            }
        }

        resultado.push(copia);
    }

    return resultado;
}

app.post('/api/caj/procesar/:id', (req, res, next) => {
    upload.single('archivoEscritoBase')(req, res, (err) => {
        if (err) {
            return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
                ok: false,
                error: 'Archivo de escrito base inválido o superior a 15 MB'
            });
        }
        next();
    });
}, async (req, res) => {
    try {
        const { id } = req.params;
        const body = req.body || {};
        const tipoEscrito = String(body.tipoEscrito || '').trim();
        const modeloId = String(body.modeloId || '').trim();
        const escritoBaseManual = String(body.escritoBaseTexto || '').trim();
        const instruccionesAsesor = String(body.instruccionesAsesor || '').trim();

        let perfilAbogado = null;
        if (body.perfilAbogado) {
            if (typeof body.perfilAbogado === 'object') {
                perfilAbogado = body.perfilAbogado;
            } else if (typeof body.perfilAbogado === 'string') {
                try {
                    perfilAbogado = JSON.parse(body.perfilAbogado);
                } catch (_) {
                    perfilAbogado = null;
                }
            }
        }

        const docSnap = await dbFirestore.collection('casos_caj').doc(id).get();
        if (!docSnap.exists) {
            return res.status(404).json({ ok: false, error: 'Expediente no encontrado' });
        }

        let modeloSeleccionado = null;
        if (modeloId) {
            try {
                modeloSeleccionado = await obtenerTextoModelo(modeloId);
            } catch (errModelo) {
                return res.status(400).json({
                    ok: false,
                    error: errModelo.message || 'No se pudo cargar el modelo seleccionado'
                });
            }

            if (!modeloSeleccionado.texto || !modeloSeleccionado.texto.trim()) {
                return res.status(400).json({
                    ok: false,
                    error: 'El modelo seleccionado es un PDF escaneado sin texto extraíble. Súbalo en DOCX o PDF con texto seleccionable.'
                });
            }
        }

        let escritoBaseFinal = escritoBaseManual;
        let nombreEscritoBase = '';

        if (req.file) {
            let extraccionBase;
            try {
                extraccionBase = await extraerTextoDesdeBuffer(
                    req.file.buffer,
                    req.file.originalname
                );
            } catch (errBase) {
                return res.status(400).json({
                    ok: false,
                    error: errBase.message || 'Archivo de escrito base no válido'
                });
            }

            if (!extraccionBase.texto || !extraccionBase.texto.trim()) {
                return res.status(400).json({
                    ok: false,
                    error: 'El archivo del escrito base no contiene texto extraíble (posible PDF escaneado). Pegue el texto manualmente o suba un DOCX.'
                });
            }
            nombreEscritoBase = req.file.originalname;
            escritoBaseFinal = escritoBaseManual
                ? `${extraccionBase.texto}\n\n[NOTAS ADICIONALES DEL ASESOR SOBRE EL ESCRITO BASE]:\n${escritoBaseManual}`
                : extraccionBase.texto;
        }

        const datosCasoBD = docSnap.data();
        const documentosEnMemoria = await hidratarDocumentosEnMemoriaCAJ(datosCasoBD.documentos_probatorios);
        const perfilAbogadoFinal = perfilAbogado || datosCasoBD.abogado_patrocinante || null;

        const opcionesRedaccion = {
            tipoEscrito,
            modelo: modeloSeleccionado,
            escritoBase: escritoBaseFinal,
            nombreEscritoBase,
            instruccionesAsesor,
            perfilAbogado: perfilAbogadoFinal
        };

        const caso = {
            id,
            ...datosCasoBD,
            documentos_probatorios: documentosEnMemoria
        };

        console.log(`⚖️ Ejecutando Matriz Forense para expediente ${id}${modeloSeleccionado ? ` con modelo "${modeloSeleccionado.titulo}"` : ''}...`);
        const informe = await generarInformeJuridico(caso, opcionesRedaccion);

        console.log(`📝 Confeccionando escrito formal OJV (${tipoEscrito || 'Demanda'}) en modo dual...`);
        const resultadoDual = await confeccionarEscritoDual(caso, tipoEscrito || 'Demanda', informe, opcionesRedaccion);
        const escrito = resultadoDual.escrito;

        await actualizarDictamenYEscrito(id, informe, escrito);

        let rutaDocxGuardado = '';
        let nombreDocxGuardado = '';

        if (resultadoDual.docxBuffer && Buffer.isBuffer(resultadoDual.docxBuffer)) {
            rutaDocxGuardado = `expedientes/${id}/ultimo_escrito_ensamblado.docx`;
            nombreDocxGuardado = resultadoDual.nombreArchivoDocx || 'Escrito_CAJ.docx';
            try {
                await storageBucket.file(rutaDocxGuardado).save(resultadoDual.docxBuffer, {
                    resumable: false,
                    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                    metadata: {
                        cacheControl: 'no-store'
                    }
                });
            } catch (errStorageDocx) {
                console.warn('⚠️ No se pudo respaldar el DOCX ensamblado en Storage:', errStorageDocx.message);
                rutaDocxGuardado = '';
            }
        }

        try {
            await dbFirestore.collection('casos_caj').doc(id).update({
                modo_redaccion: resultadoDual.modo || 'redaccion_inteligente',
                alertas_faltantes: Array.isArray(resultadoDual.alertasFaltantes) ? resultadoDual.alertasFaltantes : [],
                ultimo_docx_path: rutaDocxGuardado,
                ultimo_docx_nombre: nombreDocxGuardado,
                ultimo_docx_actualizado: rutaDocxGuardado ? new Date().toISOString() : ''
            });
        } catch (errMeta) {
            console.warn('⚠️ No se pudieron actualizar metadatos de redacción dual en Firestore:', errMeta.message);
        }

        res.json({
            ok: true,
            informe,
            escrito,
            modoRedaccion: resultadoDual.modo || 'redaccion_inteligente',
            alertasFaltantes: Array.isArray(resultadoDual.alertasFaltantes) ? resultadoDual.alertasFaltantes : [],
            modeloUsado: modeloSeleccionado ? modeloSeleccionado.titulo : null,
            tieneDocxEnsamblado: Boolean(resultadoDual.docxBuffer),
            nombreArchivoDocx: resultadoDual.nombreArchivoDocx || null,
            docxBase64: resultadoDual.docxBuffer ? resultadoDual.docxBuffer.toString('base64') : null
        });
    } catch (e) {
        console.error("❌ Error al procesar caso CAJ:", e.message);
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get('/api/caj/casos/:id/escrito-docx', async (req, res) => {
    try {
        if (!req.usuarioFirebase?.uid) {
            return res.status(401).json({ ok: false, error: 'Autenticacion requerida' });
        }

        const { puedeAdministrarExpediente } = require('./permisos_expedientes_caj');
        const id = req.params.id;

        if (!id || id.includes('/')) {
            return res.status(400).json({ ok: false, error: 'Identificador invalido' });
        }

        const docSnap = await dbFirestore.collection('casos_caj').doc(id).get();
        if (!docSnap.exists) {
            return res.status(404).json({ ok: false, error: 'Expediente no disponible' });
        }

        const caso = docSnap.data();
        if (!puedeAdministrarExpediente(caso, req.usuarioFirebase.uid)) {
            return res.status(404).json({ ok: false, error: 'Expediente no disponible' });
        }

        const rutaDocx = String(caso.ultimo_docx_path || '').trim();
        const rutaEsperada = `expedientes/${id}/ultimo_escrito_ensamblado.docx`;
        if (!rutaDocx || rutaDocx !== rutaEsperada) {
            return res.status(404).json({ ok: false, error: 'Este expediente no tiene un escrito DOCX ensamblado disponible.' });
        }

        const [buffer] = await storageBucket.file(rutaEsperada).download();
        const nombreLimpio = String(caso.ultimo_docx_nombre || 'Escrito_CAJ.docx')
            .replace(/[^a-zA-Z0-9._\-]/g, '_');

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        res.setHeader('Content-Disposition', `attachment; filename="${nombreLimpio}"`);
        return res.send(buffer);
    } catch (error) {
        console.error('❌ Error al descargar escrito DOCX ensamblado:', error.message);
        return res.status(500).json({ ok: false, error: 'No fue posible recuperar el archivo DOCX ensamblado.' });
    }
});

// 3B. Crear y abrir el borrador del escrito en Documentos de Google (Drive personal o Apps Script)
app.post('/api/caj/casos/:id/google-docs', async (req, res) => {
    try {
        const { id } = req.params;
        const urlDirecta = String(req.body?.url || '').trim();

        if (urlDirecta) {
            if (!/^https:\/\/docs\.google\.com\/document\/d\/[a-zA-Z0-9_-]+/i.test(urlDirecta)) {
                return res.status(400).json({
                    ok: false,
                    error: 'La URL del documento de Google Docs no es válida.'
                });
            }

            const docRefDirecto = dbFirestore.collection('casos_caj').doc(id);
            const docSnapDirecto = await docRefDirecto.get();
            if (!docSnapDirecto.exists) {
                return res.status(404).json({ ok: false, error: 'Expediente no encontrado' });
            }

            const docIdDirecto = String(req.body?.docId || '').trim();
            const tituloDirecto = String(req.body?.titulo || 'Escrito Judicial CAJ').trim();
            const propietarioDirecto = String(req.body?.propietario || '').trim();

            await docRefDirecto.update({
                google_doc_url: urlDirecta,
                google_doc_id: docIdDirecto,
                google_doc_titulo: tituloDirecto,
                google_doc_propietario: propietarioDirecto,
                google_doc_actualizado: new Date().toISOString()
            });

            return res.json({
                ok: true,
                url: urlDirecta,
                docId: docIdDirecto,
                titulo: tituloDirecto
            });
        }

        const webAppUrl = String(process.env.GOOGLE_DOCS_WEBAPP_URL || '').trim();
        const webAppToken = String(process.env.GOOGLE_DOCS_TOKEN || '').trim();

        if (!webAppUrl || !webAppToken) {
            return res.status(503).json({
                ok: false,
                error: 'Falta configurar GOOGLE_DOCS_WEBAPP_URL o GOOGLE_DOCS_TOKEN en las variables de entorno del servidor.'
            });
        }

        const docRef = dbFirestore.collection('casos_caj').doc(id);
        const docSnap = await docRef.get();
        if (!docSnap.exists) {
            return res.status(404).json({ ok: false, error: 'Expediente no encontrado' });
        }

        const caso = docSnap.data();
        const contenido = String(
            req.body?.contenido ||
            caso.escrito_judicial ||
            caso.escrito_borrador ||
            ''
        ).trim();

        if (!contenido) {
            return res.status(400).json({
                ok: false,
                error: 'El expediente aún no tiene un borrador de escrito generado para enviar a Google Docs.'
            });
        }

        const nombreUsuario = String(
            caso.usuario_nombre ||
            caso.usuario?.nombre ||
            'Usuario CAJ'
        ).trim();
        const materia = String(caso.materia || 'Judicial').trim();
        const tituloPersonalizado = String(req.body?.titulo || '').trim();
        const tituloFinal = tituloPersonalizado || `Escrito CAJ - ${nombreUsuario} (${materia})`;

        console.log(`📄 Exportando borrador a Google Docs para expediente ${id}...`);

        const respuestaGas = await fetch(webAppUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            redirect: 'follow',
            body: JSON.stringify({
                token: webAppToken,
                titulo: tituloFinal,
                contenido
            })
        });

        const textoCrudo = await respuestaGas.text();
        if (textoCrudo.trim().startsWith('<')) {
            throw new Error(
                'Google Apps Script devolvió una página HTML en lugar de JSON. Verifica que la Aplicación Web esté publicada con acceso para "Cualquier persona".'
            );
        }

        let dataGas = null;
        try {
            dataGas = JSON.parse(textoCrudo);
        } catch (_) {
            throw new Error('Respuesta inválida recibida desde Google Apps Script.');
        }

        if (!respuestaGas.ok || !dataGas || !dataGas.ok || !dataGas.url) {
            throw new Error(
                (dataGas && dataGas.error) ||
                `Google Apps Script rechazó la creación del documento (HTTP ${respuestaGas.status}).`
            );
        }

        await docRef.update({
            google_doc_url: dataGas.url,
            google_doc_id: dataGas.docId || '',
            google_doc_titulo: dataGas.titulo || tituloFinal,
            google_doc_actualizado: new Date().toISOString()
        });

        return res.json({
            ok: true,
            url: dataGas.url,
            docId: dataGas.docId || '',
            titulo: dataGas.titulo || tituloFinal
        });
    } catch (error) {
        console.error('❌ Error al exportar escrito a Google Docs:', error.message);
        return res.status(500).json({
            ok: false,
            error: error.message || 'No se pudo generar el documento en Google Docs'
        });
    }
});

// 4. Recepción múltiple de documentos adjuntos (PDF, DOCX o Imágenes -> respaldo en Storage + PDF automático + análisis IA)
app.post('/api/caj/adjuntos/:id', upload.any(), async (req, res) => {
    try {
        const { id } = req.params;
        const archivos = Array.isArray(req.files) && req.files.length > 0
            ? req.files
            : (req.file ? [req.file] : []);

        if (archivos.length === 0) {
            return res.status(400).json({ ok: false, error: 'No se recibió ningún archivo' });
        }

        const docSnap = await dbFirestore.collection('casos_caj').doc(id).get();
        if (!docSnap.exists) {
            return res.status(404).json({ ok: false, error: 'Expediente no encontrado' });
        }

        const notaContexto = String(req.body?.notaContexto || '').trim();
        const rolForzadoRaw = String(req.body?.rolDocumental || '').trim();
        const rolForzado = ['expediente_ebook', 'prueba_documental', 'borrador_interno'].includes(rolForzadoRaw)
            ? rolForzadoRaw
            : '';

        const casoActual = docSnap.data() || {};
        const fichaJuridicaActual = casoActual.ficha_juridica && typeof casoActual.ficha_juridica === 'object'
            ? { ...casoActual.ficha_juridica }
            : {};
        let datosCausaAutocompletados = null;
        const procesados = [];
        const errores = [];

        for (const archivo of archivos) {
            try {
                console.log(`📎 Recibido archivo '${archivo.originalname}' (${archivo.mimetype}) para expediente ${id}`);

                const mensajeWebId = `web_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
                const metaStorage = await guardarDocumentoCAJ({
                    expedienteId: id,
                    sessionId: 'dashboard',
                    mensajeId: mensajeWebId,
                    buffer: archivo.buffer,
                    mimeType: archivo.mimetype,
                    nombreArchivo: archivo.originalname
                });

                let registroFinal = {
                    ...metaStorage,
                    mime_type: archivo.mimetype,
                    nombre_archivo: archivo.originalname,
                    origen: 'dashboard',
                    nota_asesor: notaContexto
                };

                try {
                    const infoDoc = await analizarDocumento(
                        archivo.buffer,
                        archivo.mimetype,
                        archivo.originalname,
                        notaContexto
                    );
                    registroFinal = {
                        ...registroFinal,
                        ...infoDoc,
                        nombre_archivo: archivo.originalname,
                        mime_type: archivo.mimetype,
                        origen: 'dashboard',
                        nota_asesor: notaContexto,
                        clasificacion_ia: infoDoc.tipo_documento || 'analizado',
                        estado_analisis: 'analizado'
                    };
                } catch (errIA) {
                    console.error(`⚠️ Archivo '${archivo.originalname}' guardado en Storage sin análisis IA:`, errIA.message);
                    registroFinal.tipo_documento = rolForzado === 'expediente_ebook'
                        ? 'Ebook / Expediente Judicial'
                        : (rolForzado === 'borrador_interno' ? 'Borrador / Minuta Interna' : 'Documento Adjunto');
                    registroFinal.rol_documental = rolForzado || 'prueba_documental';
                    registroFinal.es_ebook = registroFinal.rol_documental === 'expediente_ebook';
                    registroFinal.incluir_en_prueba = registroFinal.rol_documental === 'prueba_documental';
                    registroFinal.resumen_probatorio = notaContexto || 'Archivo guardado en Storage (análisis IA pendiente).';
                    registroFinal.glosa_para_otrosi = `Documento "${archivo.originalname}" acompañado por la parte.`;
                    registroFinal.estado_analisis = 'error_analisis';
                }

                if (rolForzado) {
                    registroFinal.rol_documental = rolForzado;
                    registroFinal.es_ebook = rolForzado === 'expediente_ebook';
                    registroFinal.incluir_en_prueba = rolForzado === 'prueba_documental';
                }

                await guardarDocumentoEnCaso(id, registroFinal);

                const dc = registroFinal.datos_causa_detectados && typeof registroFinal.datos_causa_detectados === 'object'
                    ? registroFinal.datos_causa_detectados
                    : null;

                if (dc && (registroFinal.es_ebook || dc.rit || dc.ruc || dc.tribunal || dc.caratula)) {
                    const cambiosCausa = {};
                    let modificoFichaJur = false;

                    if (dc.tribunal && !String(casoActual.tribunal || '').trim()) {
                        cambiosCausa.tribunal = dc.tribunal;
                        casoActual.tribunal = dc.tribunal;
                    }
                    if (dc.rit) {
                        if (!String(casoActual.rit || '').trim()) {
                            cambiosCausa.rit = dc.rit;
                            casoActual.rit = dc.rit;
                        }
                        if (!String(fichaJuridicaActual.numeroCausa || '').trim()) {
                            fichaJuridicaActual.numeroCausa = dc.rit;
                            modificoFichaJur = true;
                        }
                    }
                    if (dc.ruc) {
                        if (!String(casoActual.ruc || '').trim()) {
                            cambiosCausa.ruc = dc.ruc;
                            casoActual.ruc = dc.ruc;
                        }
                        if (!String(fichaJuridicaActual.ruc || '').trim()) {
                            fichaJuridicaActual.ruc = dc.ruc;
                            modificoFichaJur = true;
                        }
                    }
                    if (dc.caratula) {
                        if (!String(casoActual.caratula || '').trim()) {
                            cambiosCausa.caratula = dc.caratula;
                            casoActual.caratula = dc.caratula;
                        }
                        if (!String(fichaJuridicaActual.caratula || '').trim()) {
                            fichaJuridicaActual.caratula = dc.caratula;
                            modificoFichaJur = true;
                        }
                    }
                    if (dc.etapa && !String(fichaJuridicaActual.estado || '').trim()) {
                        fichaJuridicaActual.estado = dc.etapa;
                        modificoFichaJur = true;
                    }

                    if (modificoFichaJur) {
                        cambiosCausa.ficha_juridica = fichaJuridicaActual;
                    }

                    if (Object.keys(cambiosCausa).length > 0) {
                        await dbFirestore.collection('casos_caj').doc(id).update(cambiosCausa);
                        datosCausaAutocompletados = {
                            tribunal: casoActual.tribunal || '',
                            rit: fichaJuridicaActual.numeroCausa || casoActual.rit || '',
                            ruc: fichaJuridicaActual.ruc || casoActual.ruc || '',
                            caratula: fichaJuridicaActual.caratula || casoActual.caratula || '',
                            estado: fichaJuridicaActual.estado || ''
                        };
                    }
                }

                procesados.push({
                    nombre: archivo.originalname,
                    tipo_documento: registroFinal.tipo_documento,
                    rol_documental: registroFinal.rol_documental || 'prueba_documental',
                    es_ebook: Boolean(registroFinal.es_ebook),
                    incluir_en_prueba: Boolean(registroFinal.incluir_en_prueba),
                    convertido_a_pdf: Boolean(registroFinal.convertido_a_pdf),
                    estado_analisis: registroFinal.estado_analisis
                });
            } catch (errArchivo) {
                console.error(`❌ Error procesando '${archivo.originalname}':`, errArchivo.message);
                errores.push({
                    nombre: archivo.originalname,
                    error: errArchivo.message
                });
            }
        }

        if (procesados.length === 0) {
            return res.status(400).json({
                ok: false,
                error: errores[0]?.error || 'No se pudo procesar ningún archivo',
                errores
            });
        }

        res.json({
            ok: true,
            totalProcesados: procesados.length,
            procesados,
            datosCausaAutocompletados,
            errores
        });
    } catch (error) {
        console.error('Error al procesar adjunto:', error);
        res.status(500).json({ ok: false, error: error.message });
    }
});

app.patch('/api/caj/casos/:id/adjuntos/:index', async (req, res) => {
    try {
        if (!req.usuarioFirebase?.uid) {
            return res.status(401).json({ ok: false, error: 'Autenticacion requerida' });
        }

        const { puedeAdministrarExpediente } = require('./permisos_expedientes_caj');
        const { id, index } = req.params;
        const idx = parseInt(index, 10);

        if (!id || id.includes('/') || Number.isNaN(idx) || idx < 0) {
            return res.status(400).json({ ok: false, error: 'Parámetros inválidos' });
        }

        const docRef = dbFirestore.collection('casos_caj').doc(id);
        const docSnap = await docRef.get();
        if (!docSnap.exists) {
            return res.status(404).json({ ok: false, error: 'Expediente no disponible' });
        }

        const caso = docSnap.data();
        if (!puedeAdministrarExpediente(caso, req.usuarioFirebase.uid)) {
            return res.status(404).json({ ok: false, error: 'Expediente no disponible' });
        }

        const lista = Array.isArray(caso.documentos_probatorios)
            ? [...caso.documentos_probatorios]
            : [];

        if (idx >= lista.length) {
            return res.status(404).json({ ok: false, error: 'Documento no encontrado en el expediente' });
        }

        let actual = lista[idx];
        if (typeof actual === 'string' && actual.startsWith('{')) {
            try { actual = JSON.parse(actual); } catch (_) { actual = {}; }
        }
        const actualizado = actual && typeof actual === 'object' ? { ...actual } : {};
        const body = req.body || {};

        if (typeof body.rol_documental === 'string') {
            const rol = body.rol_documental.trim();
            if (['expediente_ebook', 'prueba_documental', 'borrador_interno'].includes(rol)) {
                actualizado.rol_documental = rol;
                actualizado.es_ebook = rol === 'expediente_ebook';
                if (rol !== 'prueba_documental') {
                    actualizado.incluir_en_prueba = false;
                } else if (typeof body.incluir_en_prueba !== 'boolean') {
                    actualizado.incluir_en_prueba = true;
                }
            }
        }

        if (typeof body.incluir_en_prueba === 'boolean') {
            const rolEfectivo = actualizado.rol_documental || 'prueba_documental';
            actualizado.incluir_en_prueba = rolEfectivo === 'prueba_documental' ? body.incluir_en_prueba : false;
        }

        if (typeof body.glosa_para_otrosi === 'string') {
            actualizado.glosa_para_otrosi = body.glosa_para_otrosi.trim().slice(0, 1000);
        }

        if (typeof body.nota_asesor === 'string') {
            actualizado.nota_asesor = body.nota_asesor.trim().slice(0, 600);
        }

        actualizado.revision_asesor = 'revisado';
        actualizado.clasificacion_confirmada = true;
        lista[idx] = actualizado;

        await docRef.update({
            documentos_probatorios: lista
        });

        return res.json({
            ok: true,
            index: idx,
            documento: actualizado
        });
    } catch (error) {
        console.error('❌ Error al actualizar curaduría de adjunto:', error.message);
        return res.status(500).json({ ok: false, error: 'No fue posible actualizar la curaduría del documento.' });
    }
});

// 4B. Ver o descargar documento adjunto (original o versión convertida a PDF con ?formato=pdf)
app.get('/api/caj/casos/:id/adjuntos/:index', async (req, res) => {
    try {
        if (!storageBucket) {
            return res.status(503).json({ ok: false, error: 'Firebase Storage no configurado' });
        }

        const { id, index } = req.params;
        const idx = parseInt(index, 10);
        const descargar = req.query.descargar === '1';
        const formato = String(req.query.formato || '').trim().toLowerCase();

        const docSnap = await dbFirestore.collection('casos_caj').doc(id).get();
        if (!docSnap.exists) {
            return res.status(404).json({ ok: false, error: 'Expediente no encontrado' });
        }

        const data = docSnap.data();
        const adjuntos = Array.isArray(data.documentos_probatorios) ? data.documentos_probatorios : [];
        if (Number.isNaN(idx) || idx < 0 || idx >= adjuntos.length) {
            return res.status(404).json({ ok: false, error: 'Documento no encontrado' });
        }

        let adjunto = adjuntos[idx];
        if (typeof adjunto === 'string' && adjunto.startsWith('{')) {
            try { adjunto = JSON.parse(adjunto); } catch (_) {}
        }

        const pedirPdf = formato === 'pdf' && Boolean(adjunto?.storage_path_pdf);
        const rutaStorage = pedirPdf
            ? adjunto.storage_path_pdf
            : (adjunto?.storage_path || adjunto?.storage_path_pdf || adjunto?.storage_path_optimizado || '');

        if (!rutaStorage) {
            return res.status(404).json({ ok: false, error: 'Este documento no tiene archivo respaldado en Storage' });
        }

        const prefijoExpediente = `expedientes/${String(id).replace(/[^a-zA-Z0-9_-]/g, '_')}/`;
        if (!rutaStorage.startsWith(prefijoExpediente)) {
            return res.status(403).json({ ok: false, error: 'Ruta de documento no autorizada' });
        }

        const archivoRef = storageBucket.file(rutaStorage);
        const [existe] = await archivoRef.exists();
        if (!existe) {
            return res.status(404).json({ ok: false, error: 'Archivo no encontrado en Storage' });
        }

        const [metadata] = await archivoRef.getMetadata();
        const [buffer] = await archivoRef.download();

        let nombreBase = String(adjunto?.nombre_archivo || adjunto?.nombreArchivo || adjunto?.nombre || `documento_${idx + 1}`)
            .replace(/[\r\n"]/g, '_')
            .trim();

        const contentType = pedirPdf
            ? 'application/pdf'
            : (metadata.contentType || adjunto?.mime_type || 'application/octet-stream');

        if (pedirPdf && !nombreBase.toLowerCase().endsWith('.pdf')) {
            nombreBase = `${nombreBase.replace(/\.[^.]+$/, '')}.pdf`;
        }

        const disposicion = descargar ? 'attachment' : 'inline';
        res.setHeader('Content-Type', contentType);
        res.setHeader(
            'Content-Disposition',
            `${disposicion}; filename="${encodeURIComponent(nombreBase)}"; filename*=UTF-8''${encodeURIComponent(nombreBase)}`
        );
        return res.send(buffer);
    } catch (error) {
        console.error('Error al entregar adjunto:', error.message);
        return res.status(500).json({ ok: false, error: 'No se pudo obtener el documento' });
    }
});

// 5. Eliminar adjunto de un caso
app.delete('/api/caj/casos/:id/adjuntos/:index', async (req, res) => {
    try {
        const { id, index } = req.params;
        const idx = parseInt(index, 10);
        
        const docRef = dbFirestore.collection('casos_caj').doc(id);
        const docSnap = await docRef.get();
        if (!docSnap.exists) {
            return res.status(404).json({ ok: false, error: 'Expediente no encontrado' });
        }

        const data = docSnap.data();
        let adjuntos = data.documentos_probatorios || [];

        if (idx >= 0 && idx < adjuntos.length) {
            adjuntos.splice(idx, 1);
            await docRef.update({ documentos_probatorios: adjuntos });
            return res.json({ ok: true, mensaje: 'Documento eliminado', documentos_probatorios: adjuntos });
        } else {
            return res.status(400).json({ ok: false, error: 'Índice de documento no válido' });
        }
    } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
    }
});

// 6. Eliminar expediente completo
app.delete('/api/caj/casos/:id', async (req, res) => {
    try {
        const { id } = req.params;
        await dbFirestore.collection('casos_caj').doc(id).delete();
        res.json({ ok: true, mensaje: 'Expediente eliminado exitosamente' });
    } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
    }
});

// 7. Modificar expediente
app.put('/api/caj/casos/:id', async (req, res) => {
    try {
        const { id } = req.params;
        await actualizarCaso(id, req.body);
        res.json({ ok: true, mensaje: 'Expediente actualizado correctamente' });
    } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
    }
});

// 8. Rutas de nómina y postulantes
// CAJ_REGISTRO_ASESORES_V2 - solo coordinadores; alta pendiente sin credenciales.
function exigirCoordinadorCAJ(req, res, next) {
    const { tieneRol } = require('./usuarios_auth_caj');
    if (!tieneRol(req.perfilCAJ, 'coordinador')) {
        return res.status(403).json({ ok: false, error: 'Solo coordinacion puede gestionar asesores' });
    }
    next();
}

app.get('/api/caj/postulantes', exigirCoordinadorCAJ, async (req, res) => {
    try {
        const postulantes = await listarPostulantes();
        // Nunca exponer PINs antiguos ni campos internos de autenticacion.
        const visibles = postulantes.filter(p => p.activo === true && !p.duplicado_de).map(p => ({
            id: p.id, nombre: p.nombre || '', rut: p.rut || '',
            telefono: p.telefono || '', email: p.email || '',
            activo: p.activo === true, rol: p.rol || 'asesor',
            estado_vinculacion: p.estado_vinculacion || (p.firebase_uid ? 'vinculado' : 'pendiente')
        }));
        res.json({ ok: true, postulantes: visibles });
    } catch (error) {
        res.status(500).json({ ok: false, error: 'Error consultando asesores' });
    }
});

app.post('/api/caj/postulantes', exigirCoordinadorCAJ, async (req, res) => {
    try {
        const d = req.body || {};
        const nombre = typeof d.nombre === 'string' ? d.nombre.trim() : '';
        const rut = typeof d.rut === 'string' ? d.rut.trim() : '';
        const email = typeof d.email === 'string' ? d.email.trim().toLowerCase() : '';
        const { normalizarTelefono, normalizarRUT } = require('./firebase_caj');
        const telefono = normalizarTelefono(d.telefono);
        if (nombre.length < 3 || nombre.length > 120 ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
            !/^569\d{8}$/.test(telefono) || (rut && !normalizarRUT(rut))) {
            return res.status(400).json({ ok: false, error: 'Revise nombre, RUT, correo y WhatsApp' });
        }
        if ('pin' in d || 'firebase_uid' in d || 'roles' in d || 'activo' in d) {
            return res.status(403).json({ ok: false, error: 'Campos reservados no permitidos' });
        }
        const coleccion = dbFirestore.collection('postulantes_caj');
        // Verificar cuentas existentes: el alta NO fusiona identidades.
        const [porEmail, porTelefono] = await Promise.all([
            coleccion.where('email', '==', email).limit(1).get(),
            coleccion.where('telefono', '==', telefono).limit(1).get()
        ]);
        if (!porEmail.empty || !porTelefono.empty) {
            return res.status(409).json({ ok: false, error: 'Correo o telefono ya registrado; revisar vinculacion existente' });
        }
        const doc = await coleccion.add({
            nombre, rut: rut ? normalizarRUT(rut) : '', telefono, email,
            rol: 'asesor', activo: false, estado_vinculacion: 'pendiente',
            fecha_registro: new Date(), creado_por_uid: req.usuarioFirebase.uid
        });
        const { activarAsesor } = require('./alta_firebase_asesores_caj');
        let invitacion = null;
        let aviso = '';
        try { invitacion = await activarAsesor(doc.id, req.usuarioFirebase.uid); }
        catch (e) { console.error('[CAJ ALTA PENDIENTE]', e.code || e.message); aviso = 'Registro guardado, pero la invitacion fallo. Use Activar en el panel.'; }
        res.status(201).json({ ok: true, invitacion, aviso, postulante: {
            id: doc.id, nombre, rut, telefono, email, activo: false,
            estado_vinculacion: 'pendiente'
        }});
    } catch (error) {
        console.error('[CAJ ASESORES]', error.message);
        res.status(500).json({ ok: false, error: 'No fue posible registrar al asesor' });
    }
});

// CAJ_EDICION_887_CORREGIDA
app.put('/api/caj/postulantes/:id/editar', exigirCoordinadorCAJ, async (req, res) => {
    try {
        const id = String(req.params.id || '');

        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
            return res.status(400).json({ ok: false, error: 'ID invalido' });
        }

        const datos = req.body || {};
        const permitidos = ['nombre', 'rut', 'email', 'telefono'];

        if (Object.keys(datos).some(k => !permitidos.includes(k))) {
            return res.status(403).json({
                ok: false,
                error: 'Campos no autorizados'
            });
        }

        const { normalizarRUT, normalizarTelefono } = require('./firebase_caj');

        const nombre = String(datos.nombre || '').trim();
        const rutEntrada = String(datos.rut || '').trim();
        const rut = rutEntrada ? normalizarRUT(rutEntrada) : '';

        if (nombre.length < 3 || nombre.length > 120 || (rutEntrada && !rut)) {
            return res.status(400).json({
                ok: false,
                error: 'Nombre o RUT invalido'
            });
        }

        const col = dbFirestore.collection('postulantes_caj');
        const ref = col.doc(id);
        const anterior = await ref.get();

        if (!anterior.exists || anterior.data().duplicado_de ||
            anterior.data().activo !== true) {
            return res.status(404).json({
                ok: false,
                error: 'Asesor no encontrado o inactivo'
            });
        }

        const actual = anterior.data();
        const vinculado = Boolean(actual.firebase_uid);
        const cambios = { nombre, rut, actualizadoEn: new Date() };

        if (vinculado) {
            if ('email' in datos || 'telefono' in datos) {
                return res.status(409).json({
                    ok: false,
                    error: 'Correo y WhatsApp de cuentas vinculadas no son editables'
                });
            }
        } else {
            const email = String(datos.email || '').trim().toLowerCase();
            const telefono = normalizarTelefono(datos.telefono);

            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
                email.length > 254 || !/^569\d{8}$/.test(telefono)) {
                return res.status(400).json({
                    ok: false,
                    error: 'Correo o telefono invalido'
                });
            }

            const [correos, telefonos] = await Promise.all([
                col.where('email', '==', email).get(),
                col.where('telefono', '==', telefono).get()
            ]);

            if ([...correos.docs, ...telefonos.docs]
                .some(doc => doc.id !== id)) {
                return res.status(409).json({
                    ok: false,
                    error: 'Correo o telefono pertenece a otro asesor'
                });
            }

            cambios.email = email;
            cambios.telefono = telefono;
        }

        await dbFirestore.runTransaction(async tx => {
            const snap = await tx.get(ref);

            if (!snap.exists || snap.data().activo !== true ||
                snap.data().duplicado_de) {
                throw new Error('Asesor no disponible');
            }

            const previo = snap.data();

            if (Boolean(previo.firebase_uid) !== vinculado) {
                throw new Error('La vinculacion del asesor cambio');
            }

            const perfilRef = vinculado
                ? dbFirestore.collection('usuarios_alucilex').doc(previo.firebase_uid)
                : null;

            const perfil = perfilRef ? await tx.get(perfilRef) : null;

            if (!vinculado &&
                (String(previo.email || '').trim().toLowerCase() !==
                    String(actual.email || '').trim().toLowerCase() ||
                 normalizarTelefono(previo.telefono) !==
                    normalizarTelefono(actual.telefono))) {
                throw new Error('Los datos del asesor cambiaron; vuelva a editar');
            }

            tx.update(ref, cambios);

            if (perfil && perfil.exists) {
                tx.update(perfilRef, { nombre });
            }
        });

        return res.json({
            ok: true,
            mensaje: 'Cambios guardados correctamente'
        });

    } catch (error) {
        console.error('[CAJ EDICION ASESOR]', error.message);

        return res.status(500).json({
            ok: false,
            error: 'No fue posible guardar: ' + error.message
        });
    }
});

// CAJ_ELIMINAR_POSTULANTE_V1
app.delete('/api/caj/postulantes/:id', exigirCoordinadorCAJ, async (req, res) => {
    try {
        const id = String(req.params.id || '');

        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
            return res.status(400).json({
                ok: false, error: 'Identificador invalido'
            });
        }

        const col = dbFirestore.collection('postulantes_caj');
        const ref = col.doc(id);

        await dbFirestore.runTransaction(async tx => {
            const snap = await tx.get(ref);

            if (!snap.exists || snap.data().activo !== true) {
                const err = new Error('Postulante inexistente o inactivo');
                err.status = 404;
                throw err;
            }

            const p = snap.data();

            if (
                p.rol === 'coordinador' ||
                p.firebase_uid === req.usuarioFirebase.uid
            ) {
                const err = new Error(
                    'No se permite eliminar la cuenta de coordinación ni la propia cuenta'
                );
                err.status = 403;
                throw err;
            }

            const perfilRef = p.firebase_uid
                ? dbFirestore.collection('usuarios_alucilex').doc(p.firebase_uid)
                : null;

            const perfilSnap = perfilRef
                ? await tx.get(perfilRef)
                : null;

            if (perfilSnap && perfilSnap.exists) {
                const perfil = perfilSnap.data();

                if (
                    Array.isArray(perfil.roles) &&
                    perfil.roles.includes('coordinador')
                ) {
                    const err = new Error(
                        'No se puede desactivar un coordinador'
                    );
                    err.status = 403;
                    throw err;
                }
            }

            tx.update(ref, {
                activo: false,
                estado_vinculacion: 'retirado',
                eliminado_por_uid: req.usuarioFirebase.uid,
                fecha_eliminacion: new Date()
            });

            if (perfilSnap && perfilSnap.exists) {
                tx.update(perfilRef, {
                    activo: false,
                    actualizadoEn: new Date()
                });
            }
        });

        res.json({
            ok: true,
            mensaje: 'Postulante retirado de la nómina activa'
        });
    } catch (error) {
        console.error('[CAJ RETIRO POSTULANTE]', error.message);
        res.status(error.status || 500).json({
            ok: false,
            error: error.status
                ? error.message
                : 'No fue posible retirar al postulante'
        });
    }
});

// CAJ_ALTA_FIREBASE_V1 - Solo coordinacion autorizada.
app.post('/api/caj/postulantes/:id/activar', exigirCoordinadorCAJ, async (req, res) => {
  try {
    const { activarAsesor } = require('./alta_firebase_asesores_caj');
    const resultado = await activarAsesor(req.params.id, req.usuarioFirebase.uid);
    res.json(resultado);
  } catch (e) {
    console.error('[ALTA CAJ]', e.code || e.message);
    res.status(e.status || 500).json({ok:false,error:e.status ? e.message : 'No se pudo activar la cuenta. Consulte el servidor.'});
  }
});

// 9. Login al Despacho Jurídico CAJ
app.post('/api/caj/auth/login', async (req, res) => {
    try {
        const { identificador, pin } = req.body;
        if (!identificador) {
            return res.status(400).json({ ok: false, error: 'Debe ingresar su número de WhatsApp o RUT.' });
        }
        const resultado = await validarAccesoPostulante(identificador, pin);
        res.json(resultado);
    } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
    }
});

// ============================================================
// CANAL WHATSAPP: RECEPCIÓN 24/7 EN LA NUBE Y LOCAL (BAILEYS)
// ============================================================

app.post('/api/caj/whatsapp/qr/iniciar', async (req, res) => {
    try {
        const { sessionId } = req.body;
        const idSesion = req.perfilCAJ.sessionIdWhatsApp;
        await iniciarSesion(idSesion);
        res.json({ ok: true, mensaje: 'Iniciando sesión' });
    } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
    }
});

app.get('/api/caj/whatsapp/qr/estado/:sessionId', (req, res) => {
    try {
        const { sessionId } = req.params;
        const estado = obtenerEstadoSesion(sessionId);
        res.json(estado);
    } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
    }
});

app.post('/api/caj/whatsapp/qr/desconectar', async (req, res) => {
    try {
        const { sessionId } = req.body;
        const resultado = await desconectarSesion(req.perfilCAJ.sessionIdWhatsApp);
        res.json({ ok: true, desconectado: resultado });
    } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
    }
});

// Endpoint para enviar mensajes manuales por WhatsApp CAJ (pausa la IA y registra en Firebase)
app.post('/api/caj/whatsapp/enviar', async (req, res) => {
    const { sessionId, numero, texto } = req.body;
    if (!sessionId || !numero || !texto) {
        return res.status(400).json({ ok: false, error: 'Faltan datos requeridos.' });
    }
    try {
        await enviarMensaje(req.perfilCAJ.sessionIdWhatsApp, numero, texto);
        res.json({ ok: true, mensaje: 'Mensaje enviado correctamente' });
    } catch (error) {
        console.error('Error enviando WA:', error);
        res.status(500).json({ ok: false, error: error.message });
    }
});

// Endpoint para que el asesor active/reactive la IA en un chat específico desde la lista CAJ
app.post('/api/caj/whatsapp/ia/activar', async (req, res) => {
    const { sessionId, numero, activar = true, dispararSaludo = true } = req.body;
    if (!numero) {
        return res.status(400).json({ ok: false, error: 'Debe indicar el número de teléfono del cliente.' });
    }
    try {
        const estado = await activarIAEnChat(req.perfilCAJ.sessionIdWhatsApp, numero, activar, dispararSaludo);
        res.json({ ok: true, estado });
    } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
    }
});

// CAJ_CONTROL_MANUAL_IA_V1
// Control interno por expediente. Nunca envia comandos al cliente.
app.post('/api/caj/whatsapp/ia/control', async (req, res) => {
    try {
        const { casoId, accion } = req.body || {};

        if (
            typeof casoId !== 'string' ||
            !/^[a-zA-Z0-9_-]{1,200}$/.test(casoId) ||
            !['pausar', 'continuar'].includes(accion)
        ) {
            return res.status(400).json({
                ok: false,
                error: 'Expediente u orden invalida'
            });
        }

        const expediente = await dbFirestore
            .collection('casos_caj')
            .doc(casoId)
            .get();

        if (
            !expediente.exists ||
            expediente.data().propietario_uid !== req.usuarioFirebase.uid
        ) {
            return res.status(404).json({
                ok: false,
                error: 'Expediente no autorizado'
            });
        }

        const sessionId = req.perfilCAJ.sessionIdWhatsApp;

        if (
            typeof sessionId !== 'string' ||
            !/^[a-zA-Z0-9_-]+$/.test(sessionId)
        ) {
            return res.status(403).json({
                ok: false,
                error: 'Sesion WhatsApp no autorizada'
            });
        }

        const conversaciones = await dbFirestore
            .collection('conversaciones_whatsapp_caj')
            .where('expedienteId', '==', casoId)
            .get();

        const vinculadas = conversaciones.docs.filter(doc => {
            const data = doc.data();

            return (
                data.sessionId === sessionId &&
                typeof data.jid === 'string' &&
                /^\d+@(lid|s\.whatsapp\.net)$/.test(data.jid) &&
                doc.id === sessionId + '_' + data.jid
            );
        });

        if (vinculadas.length !== 1) {
            return res.status(409).json({
                ok: false,
                error: 'No existe una unica conversacion vinculada al expediente'
            });
        }

        const datosConversacion = vinculadas[0].data() || {};
        const jid = datosConversacion.jid;
        const control = obtenerOCrearControl(sessionId);
        const whatsappCaj = require('./whatsapp_caj');
        const estadoSesion = whatsappCaj.obtenerEstadoSesion(sessionId);
        const conectado = estadoSesion?.estado === 'conectado';

        // CAJ_CONTROL_IA_PERSISTENTE_V2
        // La orden se guarda en Firestore (conversacion + expediente)
        // aunque WhatsApp este reconectando. Con conexion activa se
        // aplica ademas en RAM y se despacha el mensaje pendiente.
        let impulsoEntrevista = null;

        if (accion === 'continuar') {
            await control.guardarControlIA(jid, {
                pausado: false,
                ia_habilitada: true
            });

            control.aplicarControlIA(jid, 'continuar');

            if (conectado && control.permitido(jid)) {
                await control.reactivar(jid).catch(errorReactivar => {
                    console.error(
                        '[CAJ CONTROL IA] No se pudo reactivar en RAM:',
                        errorReactivar.message
                    );
                });

                const resultadoActivacion = await whatsappCaj.activarIAEnChat(
                    sessionId,
                    jid,
                    true,
                    true,
                    true,
                    true
                ).catch(errorPendiente => {
                    console.error(
                        '[CAJ CONTROL IA] Error despachando mensaje pendiente:',
                        errorPendiente.message
                    );
                    return null;
                });

                impulsoEntrevista = resultadoActivacion?.impulsoEntrevista || null;
            }
        } else {
            await control.guardarControlIA(jid, { pausado: true });

            control.aplicarControlIA(jid, 'pausar');

            if (conectado && control.permitido(jid)) {
                await control.pausarManual(jid).catch(errorPausar => {
                    console.error(
                        '[CAJ CONTROL IA] No se pudo pausar en RAM:',
                        errorPausar.message
                    );
                });
            }
        }

        const aviso = conectado
            ? null
            : 'Orden guardada; WhatsApp se esta reconectando y la IA la aplicara al recuperar la conexion';

        return res.json({
            ok: true,
            accion,
            pausado: accion === 'pausar',
            ...(aviso ? { aviso } : {}),
            ...(impulsoEntrevista ? { impulsoEntrevista } : {}),
            mensaje: accion === 'pausar'
                ? 'IA pausada por el asesor'
                : (
                    impulsoEntrevista?.enviado === true
                        ? 'IA activada y siguiente pregunta enviada al cliente'
                        : 'IA autorizada para continuar al recibir un mensaje del cliente'
                )
        });

    } catch (error) {
        console.error('[CAJ CONTROL IA]', error.message);
        return res.status(500).json({
            ok: false,
            error: 'No fue posible ejecutar la orden de IA'
        });
    }
});
// Enlace directo de conveniencia a la interfaz
app.get('/caj', (req, res) => {
    res.sendFile(path.join(__dirname, 'caj_dashboard.html'));
});

Sentry.setupExpressErrorHandler(app);

const PORT = process.env.PORT || 3001;

const servidorHttp = app.listen(PORT, () => {
    console.log(`Servidor ALUCILEX Blindado y Sincronizado en puerto ${PORT}`);

    (async () => {
        try {
            if (!dbFirestore) {
                throw new Error('Firestore no disponible');
            }

            const fs = require('fs');
            const carpetaCredenciales = path.join(__dirname, 'auth_caj');

            const snapshot = await dbFirestore
                .collection('usuarios_alucilex')
                .where('activo', '==', true)
                .get();

            const sesionesUnicas = new Set();

            for (const documento of snapshot.docs) {
                const perfil = documento.data();

                if (
                    !Array.isArray(perfil.roles) ||
                    !perfil.roles.some(rol =>
                        ['asesor', 'coordinador'].includes(rol)
                    )
                ) {
                    continue;
                }

                const sessionId = perfil.sessionIdWhatsApp;

                if (
                    typeof sessionId !== 'string' ||
                    !/^[a-zA-Z0-9_-]+$/.test(sessionId) ||
                    sesionesUnicas.has(sessionId)
                ) {
                    continue;
                }

                sesionesUnicas.add(sessionId);

                const archivoCredenciales = path.join(
                    carpetaCredenciales,
                    sessionId,
                    'creds.json'
                );

                if (!fs.existsSync(archivoCredenciales) &&
                    process.env.ALUCILEX_WHATSAPP_PERSISTENCIA === '1') {
                    try {
                        const { obtenerEstadoRespaldo } = require('./storage_sesiones_caj');
                        const estadoRespaldo = await obtenerEstadoRespaldo(sessionId);
                        if (estadoRespaldo?.revocado === true || !estadoRespaldo?.version) {
                            console.log(`[CAJ WHATSAPP] Sin respaldo recuperable: ${sessionId}`);
                            continue;
                        }
                    } catch (errorRespaldo) {
                        console.error(
                            `[CAJ WHATSAPP] No se pudo consultar respaldo de ${sessionId}:`,
                            errorRespaldo.message
                        );
                        continue;
                    }
                }
                if (!fs.existsSync(archivoCredenciales) &&
                    process.env.ALUCILEX_WHATSAPP_PERSISTENCIA !== '1') {
                    console.log(
                        `[CAJ WHATSAPP] Sin credenciales guardadas: ${sessionId}`
                    );
                    continue;
                }

                try {
                    console.log(
                        `[CAJ WHATSAPP] Recuperando sesion: ${perfil.nombre || sessionId}`
                    );

                    const sesionIniciada = await iniciarSesion(sessionId, true);

                    if (!sesionIniciada) {
                        console.warn(
                            `[CAJ WHATSAPP] Sesion ${sessionId} en espera de reintento automatico`
                        );
                    }

                } catch (error) {
                    console.error(
                        `[CAJ WHATSAPP] Error en ${sessionId}: ${error.message}`
                    );
                }
            }

            console.log('[CAJ WHATSAPP] Revision de sesiones finalizada.');

        } catch (error) {
            console.error(
                '[CAJ WHATSAPP] Error de recuperacion multiusuario:',
                error.message
            );
        }
    })();
});

// ============================================================
// CAJ_APAGADO_ORDENADO_V1
// Libera el lease de Firestore y cierra sockets al recibir
// SIGTERM/SIGINT (Render) para evitar bloqueos al desplegar.
// ============================================================

let apagadoEnCurso = false;

async function apagarServidor(senal) {
    if (apagadoEnCurso) return;
    apagadoEnCurso = true;

    console.log(
        `[CAJ APAGADO] Senal ${senal} recibida; cerrando servidor y liberando sesiones...`
    );

    const salidaSeguridad = setTimeout(() => {
        console.error(
            '[CAJ APAGADO] Tiempo de seguridad de 8s agotado; forzando salida'
        );
        process.exit(0);
    }, 8000);

    try {
        await new Promise(resolve => {
            let finalizado = false;
            const finalizar = () => {
                if (finalizado) return;
                finalizado = true;
                resolve();
            };

            servidorHttp.close(finalizar);
            const respaldoCierre = setTimeout(finalizar, 2000);
            respaldoCierre.unref?.();
        });
    } catch (error) {
        console.error(
            '[CAJ APAGADO] Error cerrando servidor HTTP:',
            error.message
        );
    }

    try {
        await detenerTodasLasSesiones();
    } catch (error) {
        console.error(
            '[CAJ APAGADO] Error liberando sesiones WhatsApp:',
            error.message
        );
    }

    clearTimeout(salidaSeguridad);
    console.log('[CAJ APAGADO] Cierre completado');
    process.exit(0);
}

process.on('SIGTERM', () => {
    apagarServidor('SIGTERM');
});

process.on('SIGINT', () => {
    apagarServidor('SIGINT');
});

process.on('unhandledRejection', error => {
    console.error(
        '[CAJ] Promesa rechazada sin manejar:',
        error?.message || error
    );

    try {
        Sentry.captureException(error);
    } catch (_) {}
});