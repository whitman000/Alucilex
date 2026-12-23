
'use strict';

const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    downloadMediaMessage,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    Browsers
} = require('@whiskeysockets/baileys');

const {
    registrarMapeoLidTelefonoCAJ
} = require('./firebase_caj');

// CAJ_GUARDAR_MAPEO_LID_V3
const qrcode = require('qrcode');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const persistencia = require('./gestor_persistencia_caj');

const {
    crearControlConversaciones,
    ETIQUETAS_CAJ,
    evaluarAccesoPorEtiquetas
} = require('./control_conversaciones_caj');

const {
    crearRepositorioWhatsAppFirebase,
    obtenerAsesorActivoCAJ,
    normalizarTelefono
} = require('./firebase_caj');

const {
    analizarMensajeWhatsAppCAJ
} = require('./motor_caj');
const {
    transcribirAudioCAJ
} = require('./transcribir_audio_caj');

const {
    guardarDocumentoCAJ
} = require('./procesar_documentos_caj');

const {
    analizarDocumento
} = require('./procesador_documentos');


// ============================================================
// ADMINISTRACION INDEPENDIENTE DE SESIONES
// ============================================================

const sesiones = new Map();
const estados = new Map();
const controles = new Map();

const iniciosPendientes = new Map();
const reconexionesPendientes = new Map();
const reintentosBloqueo = new Map();
const restauracionesPermisos = new Map();
const desconexionesPendientes = new Map();
const sesionesDetenidas = new Set();
const generaciones = new Map();
const conflictosConsecutivos = new Map();
const respaldosPendientes = new Map();
const vinculacionesPendientes = new Set();

const idsEnviadosPorBot = new Set();
// CAJ_IDENTIFICAR_BOT_POR_TEXTO_V1
const textosEnviadosPorBot = new Map();
const envioBotReciente = new Map();
const ultimosMensajesCliente = new Map();

const MAX_CONFLICTOS = 5;
const DEMORA_NORMAL = 10000;
const DEMORA_CONFLICTO = 30000;
const DEMORAS_BLOQUEO = [15000, 30000, 45000, 60000];

const authDir = path.join(__dirname, 'auth_caj');

if (!fs.existsSync(authDir)) {
    fs.mkdirSync(authDir, { recursive: true });
}

// ============================================================
// IDENTIFICACION Y CONTROL DE CONEXIONES
// ============================================================

function generacionActual(sessionId) {
    return generaciones.get(sessionId) || 0;
}

function incrementarGeneracion(sessionId) {
    const siguiente = generacionActual(sessionId) + 1;
    generaciones.set(sessionId, siguiente);
    return siguiente;
}

function cancelarReconexiones(sessionId) {
    const temporizador = reconexionesPendientes.get(sessionId);

    if (temporizador) {
        clearTimeout(temporizador);
    }

    reconexionesPendientes.delete(sessionId);
}

// CAJ_REINTENTO_LEASE_V1
// Reintento controlado cuando la exclusividad en Firestore
// esta retenida por otra instancia (p. ej. durante un despliegue).
function cancelarReintentoBloqueo(sessionId) {
    const temporizador = reintentosBloqueo.get(sessionId);

    if (temporizador) {
        clearTimeout(temporizador);
    }

    reintentosBloqueo.delete(sessionId);
}

function programarReintentoBloqueo(sessionId, intento = 0) {
    if (sesionesDetenidas.has(sessionId)) return;
    if (reintentosBloqueo.has(sessionId)) return;

    const demora = DEMORAS_BLOQUEO[
        Math.min(intento, DEMORAS_BLOQUEO.length - 1)
    ];

    const temporizador = setTimeout(() => {
        reintentosBloqueo.delete(sessionId);

        if (sesionesDetenidas.has(sessionId) || sesiones.has(sessionId)) {
            return;
        }

        iniciarSesion(sessionId, true, intento + 1).catch(error => {
            console.error(
                `[CAJ BAILEYS] Error reintentando sesion bloqueada ${sessionId}:`,
                error.message
            );
        });
    }, demora);

    reintentosBloqueo.set(sessionId, temporizador);

    console.log(
        `[CAJ WHATSAPP] Reintento de sesion ${sessionId} programado en ${Math.round(demora / 1000)}s (intento ${intento + 1})`
    );
}

function registrarIdMensajeBot(id) {
    if (!id) return;

    idsEnviadosPorBot.add(String(id));

    if (idsEnviadosPorBot.size > 3000) {
        idsEnviadosPorBot.delete(
            idsEnviadosPorBot.values().next().value
        );
    }
}

function formatearJid(numeroOJid) {
    const valor = String(numeroOJid || '').trim();

    if (valor.endsWith('@s.whatsapp.net')) {
        return valor;
    }

    const numero = normalizarTelefono(valor);

    return numero ? `${numero}@s.whatsapp.net` : '';
}

// ============================================================
// ETIQUETAS DE WHATSAPP BUSINESS
// ============================================================

// CAJ_ETIQUETAS_DENTRO_SESION_V1
// Los nombres de etiquetas viven dentro de la carpeta de sesion
// para viajar en el respaldo cifrado. Se mantiene lectura de la ruta anterior.
function rutaEtiquetasSesion(sessionId) {
    return path.join(authDir, sessionId, 'etiquetas.json');
}

function rutaEtiquetasAnterior(sessionId) {
    return path.join(authDir, `etiquetas_${sessionId}.json`);
}

function cargarEtiquetasGuardadas(sessionId) {
    try {
        const archivo = rutaEtiquetasSesion(sessionId);

        if (fs.existsSync(archivo)) {
            return JSON.parse(
                fs.readFileSync(archivo, 'utf8')
            );
        }

        const anterior = rutaEtiquetasAnterior(sessionId);

        if (fs.existsSync(anterior)) {
            return JSON.parse(
                fs.readFileSync(anterior, 'utf8')
            );
        }
    } catch (error) {
        console.warn(
            '[CAJ] Error leyendo etiquetas:',
            error.message
        );
    }

    return [];
}

function guardarEtiquetasSesion(sessionId, listaEtiquetas) {
    try {
        const archivo = rutaEtiquetasSesion(sessionId);

        fs.mkdirSync(path.dirname(archivo), { recursive: true });

        fs.writeFileSync(
            archivo,
            JSON.stringify(listaEtiquetas, null, 2),
            'utf8'
        );
    } catch (error) {
        console.warn(
            '[CAJ] Error guardando etiquetas:',
            error.message
        );
    }
}

// CAJ_PERMISO_IA_FIRESTORE_V1
async function persistirPermisoIAFirestore(sessionId, chatId, iaHabilitada) {
    try {
        const { db } = require('./firebase_caj');

        if (db && /^\d+@(lid|s\.whatsapp\.net)$/.test(chatId)) {
            await db
                .collection('conversaciones_whatsapp_caj')
                .doc(`${sessionId}_${chatId}`)
                .set({
                    jid: chatId,
                    sessionId,
                    ia_habilitada: Boolean(iaHabilitada),
                    actualizadoEn: new Date()
                }, { merge: true });
        }
    } catch (error) {
        console.warn(
            '[CAJ ETIQUETA] No se pudo persistir permiso IA en Firestore:',
            error.message
        );
    }
}

// CAJ_SINCRONIZAR_JIDS_ETIQUETA_V1
// Devuelve el chatId original y sus identidades vinculadas (@lid <-> @s.whatsapp.net)
// registradas en Firestore para la misma sesion, sin requerir indices compuestos.
async function obtenerJidsRelacionadosFirestore(sessionId, chatId) {
    const relacionados = new Set();

    if (/^\d+@(lid|s\.whatsapp\.net)$/.test(chatId)) {
        relacionados.add(chatId);
    } else {
        return [];
    }

    try {
        const { db } = require('./firebase_caj');
        if (!db) return [...relacionados];

        if (chatId.endsWith('@s.whatsapp.net')) {
            const digitosChat = chatId.split('@')[0].replace(/\D/g, '');

            if (/^\d{8,15}$/.test(digitosChat)) {
                const snapChats = await db
                    .collection('conversaciones_whatsapp_caj')
                    .where('sessionId', '==', sessionId)
                    .get();

                for (const docChat of snapChats.docs) {
                    const data = docChat.data() || {};
                    const jidDoc = typeof data.jid === 'string'
                        ? data.jid.trim()
                        : '';

                    if (!/^\d+@(lid|s\.whatsapp\.net)$/.test(jidDoc)) {
                        continue;
                    }

                    const telVerif = String(data.telefono_verificado || '').replace(/\D/g, '');
                    const telDoc = String(data.telefono || '').replace(/\D/g, '');

                    if (telVerif === digitosChat || telDoc === digitosChat) {
                        relacionados.add(jidDoc);
                    }
                }
            }
        } else if (chatId.endsWith('@lid')) {
            const docLid = await db
                .collection('conversaciones_whatsapp_caj')
                .doc(`${sessionId}_${chatId}`)
                .get();

            if (docLid.exists) {
                const data = docLid.data() || {};
                const tel = String(
                    data.telefono_verificado || data.telefono || ''
                ).replace(/\D/g, '');

                if (/^\d{8,15}$/.test(tel)) {
                    relacionados.add(`${tel}@s.whatsapp.net`);
                }
            }
        }
    } catch (error) {
        console.warn(
            '[CAJ ETIQUETA] No se pudieron resolver JIDs relacionados en Firestore:',
            error.message
        );
    }

    return [...relacionados];
}

// ============================================================
// EXTRACCION DE MENSAJES
// ============================================================

function extraerTextoMensaje(msg) {
    if (!msg || !msg.message) {
        return {
            texto: '',
            tipo: 'desconocido'
        };
    }

    const m =
        msg.message?.ephemeralMessage?.message ||
        msg.message?.viewOnceMessage?.message ||
        msg.message?.viewOnceMessageV2?.message ||
        msg.message;

    if (
        typeof m.conversation === 'string' &&
        m.conversation.trim()
    ) {
        return {
            texto: m.conversation.trim(),
            tipo: 'texto'
        };
    }

    if (
        typeof m.extendedTextMessage?.text === 'string' &&
        m.extendedTextMessage.text.trim()
    ) {
        return {
            texto: m.extendedTextMessage.text.trim(),
            tipo: 'texto'
        };
    }

    if (
        typeof m.imageMessage?.caption === 'string' &&
        m.imageMessage.caption.trim()
    ) {
        return {
            texto: m.imageMessage.caption.trim(),
            tipo: 'texto'
        };
    }

    if (
        typeof m.documentMessage?.caption === 'string' &&
        m.documentMessage.caption.trim()
    ) {
        return {
            texto: m.documentMessage.caption.trim(),
            tipo: 'texto'
        };
    }

    if (
        m.imageMessage ||
        m.documentMessage ||
        m.audioMessage ||
        m.videoMessage
    ) {
        return {
            texto: '',
            tipo: 'multimedia'
        };
    }

    return {
        texto: '',
        tipo: 'desconocido'
    };
}

// ============================================================
// CONTROL DE CONVERSACIONES Y FIREBASE
// ============================================================

function obtenerOCrearControl(sessionId) {
    if (controles.has(sessionId)) {
        return controles.get(sessionId);
    }

    const repo = crearRepositorioWhatsAppFirebase({
        sessionId,

        obtenerAsesor: async () => {
            const sock = sesiones.get(sessionId);

            const telefono = sock?.user?.id
                ? normalizarTelefono(
                    sock.user.id.split(':')[0]
                )
                : '';

            return obtenerAsesorActivoCAJ(
                sessionId,
                telefono
            );
        }
    });

    const control = crearControlConversaciones({
        repo,

        analizar: analizarMensajeWhatsAppCAJ,

        enviar: async (jid, respuesta, idSalida) => {
            const sock = sesiones.get(sessionId);

            if (
                !sock ||
                estados.get(sessionId)?.estado !== 'conectado'
            ) {
                throw new Error(
                    `Sesion ${sessionId} no conectada`
                );
            }

            registrarIdMensajeBot(idSalida);

            // Registrar el texto antes del envio para reconocer
            // ecos de WhatsApp aunque todavia no exista su ID.
            textosEnviadosPorBot.set(jid, {
                texto: respuesta,
                fecha: Date.now()
            });

            if (textosEnviadosPorBot.size > 1000) {
                textosEnviadosPorBot.delete(
                    textosEnviadosPorBot.keys().next().value
                );
            }

            envioBotReciente.set(
                jid,
                Date.now()
            );

            const enviado = await sock.sendMessage(
                jid,
                { text: respuesta }
            );

            const idReal = enviado?.key?.id;

            if (idReal) {
                registrarIdMensajeBot(idReal);
                control.registrarIdPropio(idReal);
            }

            return idReal || idSalida;
        }
    });

    const guardadas = cargarEtiquetasGuardadas(sessionId);

    if (guardadas.length > 0) {
        control.cargarNombres(guardadas);
    }

    controles.set(sessionId, control);

    return control;
}

// ============================================================
// INICIO PROTEGIDO DE SESIONES BAILEYS
// ============================================================

async function iniciarSesion(
    sessionId,
    automatico = false,
    intentoBloqueo = 0
) {
    if (desconexionesPendientes.has(sessionId)) {
        throw new Error(
            `Sesion ${sessionId} en proceso de desvinculacion`
        );
    }

    if (automatico && sesionesDetenidas.has(sessionId)) {
        return null;
    }

    if (!automatico) {
        sesionesDetenidas.delete(sessionId);
        conflictosConsecutivos.delete(sessionId);
    }

    const existente = sesiones.get(sessionId);

    if (existente) {
        return existente;
    }

    const pendiente = iniciosPendientes.get(sessionId);

    if (pendiente) {
        return pendiente;
    }

    cancelarReconexiones(sessionId);
    cancelarReintentoBloqueo(sessionId);

    const generacion = generacionActual(sessionId);

    const inicio = (async () => {
        const folder = path.join(authDir, sessionId);
        const autorizado = await persistencia.iniciar(sessionId, folder, async (error) => {
            sesionesDetenidas.add(sessionId);
            cancelarReconexiones(sessionId);
            cancelarReintentoBloqueo(sessionId);
            incrementarGeneracion(sessionId);
            const sock = sesiones.get(sessionId);
            sesiones.delete(sessionId);
            controles.get(sessionId)?.conectar(false);
            estados.set(sessionId, { estado: 'bloqueado', qr: null });
            try { sock?.ws?.close(); } catch (_) {}
            console.error(`[CAJ LEASE] Sesion detenida ${sessionId}: ${error.message}`);
        });
        if (!autorizado) {
            estados.set(sessionId, { estado: 'bloqueado', qr: null });
            console.warn(
                `[CAJ WHATSAPP] Sesion ${sessionId} bloqueada: exclusividad retenida en Firestore`
            );
            if (automatico) {
                programarReintentoBloqueo(sessionId, intentoBloqueo);
            }
            return null;
        }
        try { return await crearSesionBaileys(sessionId, generacion); }
        catch (error) {
            await persistencia.detener(sessionId).catch(() => {});
            throw error;
        }
    })();

    iniciosPendientes.set(
        sessionId,
        inicio
    );

    try {
        return await inicio;
    } finally {
        if (iniciosPendientes.get(sessionId) === inicio) {
            iniciosPendientes.delete(sessionId);
        }
    }
}

async function crearSesionBaileys(sessionId, generacion) {
    const folder = path.join(authDir, sessionId);
    const vinculacionNueva = !fs.existsSync(path.join(folder, 'creds.json'));
    if (vinculacionNueva) {
        vinculacionesPendientes.add(sessionId);
    }

    const {
        state,
        saveCreds
    } = await useMultiFileAuthState(folder);

    if (
        sesionesDetenidas.has(sessionId) ||
        generacionActual(sessionId) !== generacion
    ) {
        console.log(
            `[CAJ BAILEYS] Inicio cancelado: ${sessionId}`
        );

        return null;
    }

    const control = obtenerOCrearControl(sessionId);

    estados.set(sessionId, {
        estado: 'iniciando',
        qr: null
    });

let version;
    try {
        if (typeof fetchLatestWaWebVersion === 'function') {
            const latestWa = await fetchLatestWaWebVersion();
            if (latestWa && Array.isArray(latestWa.version) && !latestWa.error) {
                version = latestWa.version;
            }
        }
    } catch (error) {
        console.error('[CAJ BAILEYS] Error consultando version WA Web:', error.message);
    }

    if (!version) {
        try {
            if (typeof fetchLatestBaileysVersion === 'function') {
                const latestBaileys = await fetchLatestBaileysVersion();
                if (latestBaileys && Array.isArray(latestBaileys.version)) {
                    version = latestBaileys.version;
                }
            }
        } catch (error) {
            console.error('[CAJ BAILEYS] Error consultando version Baileys:', error.message);
        }
    }

    if (version) {
        console.log('[CAJ BAILEYS] Version WA Web aplicada:', version.join('.'));
    }

    const opcionesSocket = {
        auth: state,
        logger: pino({ level: 'silent' }),
        syncFullHistory: false
    };

    if (version) {
        opcionesSocket.version = version;
    }

    if (Browsers && typeof Browsers.ubuntu === 'function') {
        opcionesSocket.browser = Browsers.ubuntu('Chrome');
    }

    const sock = makeWASocket(opcionesSocket);

    function vigente() {
        return (
            sesiones.get(sessionId) === sock &&
            generacionActual(sessionId) === generacion &&
            !sesionesDetenidas.has(sessionId) &&
            persistencia.autorizado(sessionId)
        );
    }

    // ========================================================
    // GUARDADO DE CREDENCIALES
    // ========================================================

   sock.ev.on('creds.update', async () => {
        if (!vigente()) return;

        try {
            await saveCreds();
            if (persistencia.habilitado()) {
                const anterior = respaldosPendientes.get(sessionId);
                if (anterior) clearTimeout(anterior);
                const programarRespaldoCreds = (demoraMs, intentosRestantes) => {
                    const temporizador = setTimeout(() => {
                        respaldosPendientes.delete(sessionId);
                        if (!vigente()) return;
                        persistencia.respaldar(sessionId, folder)
                            .then(guardado => {
                                if (guardado) {
                                    console.log(`[CAJ RESPALDO] Sesion respaldada: ${sessionId}`);
                                }
                            })
                            .catch(error => {
                                console.error(`[CAJ RESPALDO] ${sessionId}: ${error.message}`);
                                if (
                                    intentosRestantes > 0 &&
                                    vigente() &&
                                    /Archivos (activos|modificados)/i.test(error.message)
                                ) {
                                    programarRespaldoCreds(15000, intentosRestantes - 1);
                                }
                            });
                    }, demoraMs);
                    respaldosPendientes.set(sessionId, temporizador);
                };
                programarRespaldoCreds(60000, 3);
            }
        } catch (error) {
            console.error(
                '[CAJ BAILEYS] Error guardando credenciales:',
                error.message
            );
        }
    });

    // ========================================================
    // EVENTOS DE CONEXION
    // ========================================================

    sock.ev.on('connection.update', async (update) => {
        const {
            connection,
            lastDisconnect,
            qr
        } = update;

        if (!vigente()) return;

 if (qr) {
            vinculacionesPendientes.add(sessionId);
            try {
                const qrDataUrl = await qrcode.toDataURL(qr);

                if (vigente()) {
                    estados.set(sessionId, {
                        estado: 'qr_listo',
                        qr: qrDataUrl
                    });
                }
            } catch (error) {
                console.error(
                    '[CAJ BAILEYS] Error generando QR:',
                    error.message
                );
            }
        }

        if (connection === 'close') {
            if (!vigente()) return;

            const codigo =
                lastDisconnect?.error?.output?.statusCode;

            const motivo =
                lastDisconnect?.error?.message ||
                'Motivo desconocido';

            console.error(
                `[CAJ BAILEYS] Conexion cerrada: ${sessionId}`
            );

            console.error(
                '[CAJ BAILEYS] Codigo:',
                codigo
            );

            console.error(
                '[CAJ BAILEYS] Motivo:',
                motivo
            );

            control.conectar(false);

            sesiones.delete(sessionId);

            incrementarGeneracion(sessionId);
            const respaldoPendiente = respaldosPendientes.get(sessionId);
            if (respaldoPendiente) clearTimeout(respaldoPendiente);
            respaldosPendientes.delete(sessionId);
            // La reconexion recuperara un bloqueo propio o uno ya liberado.
            await persistencia.detener(sessionId).catch(error => {
                console.error('[CAJ LEASE] Error liberando sesion:', error.message);
            });

            if (codigo === DisconnectReason.loggedOut) {
                sesionesDetenidas.add(sessionId);
                vinculacionesPendientes.delete(sessionId);
                cancelarReconexiones(sessionId);
                cancelarReintentoBloqueo(sessionId);
                await persistencia.revocar(sessionId).catch(error => {
                    console.error('[CAJ RESPALDO] No se pudo revocar:', error.message);
                });
                try {
                    if (fs.existsSync(folder)) {
                        fs.rmSync(folder, {
                            recursive: true,
                            force: true
                        });
                    }
                } catch (error) {
                    console.error('[CAJ BAILEYS] Error limpiando credenciales tras 401:', error.message);
                }
                estados.set(sessionId, {
                    estado: 'desconectado',
                    qr: null
                });

                return;
            }

            const conflictos = codigo === 440
                ? (conflictosConsecutivos.get(sessionId) || 0) + 1
                : 0;

            conflictosConsecutivos.set(
                sessionId,
                conflictos
            );

            if (conflictos >= MAX_CONFLICTOS) {
                sesionesDetenidas.add(sessionId);

                cancelarReconexiones(sessionId);

                estados.set(sessionId, {
                    estado: 'conflicto',
                    qr: null
                });

                console.error(
                    `[CAJ BAILEYS] Sesion ${sessionId} suspendida tras ${conflictos} conflictos 440`
                );

                return;
            }

            estados.set(sessionId, {
                estado: 'reconectando',
                qr: null
            });

            cancelarReconexiones(sessionId);

            const generacionReconexion =
                generacionActual(sessionId);

            const demora = codigo === 440
                ? DEMORA_CONFLICTO * conflictos
                : DEMORA_NORMAL;

            const temporizador = setTimeout(() => {
                if (
                    reconexionesPendientes.get(sessionId) !==
                    temporizador
                ) {
                    return;
                }

                reconexionesPendientes.delete(sessionId);

                if (
                    sesionesDetenidas.has(sessionId) ||
                    sesiones.has(sessionId) ||
                    generacionActual(sessionId) !==
                        generacionReconexion
                ) {
                    return;
                }

                iniciarSesion(sessionId, true).catch(error => {
                    console.error(
                        `[CAJ BAILEYS] Error reconectando ${sessionId}:`,
                        error.message
                    );
                });
            }, demora);

            reconexionesPendientes.set(
                sessionId,
                temporizador
            );
        }

        if (connection === 'open') {
            if (!vigente()) return;
            const esNuevaVinculacion = vinculacionNueva || vinculacionesPendientes.has(sessionId);
            if (esNuevaVinculacion && persistencia.habilitado()) {
                try {
                    await persistencia.nuevaVinculacion(sessionId);
                    vinculacionesPendientes.delete(sessionId);
                    console.log(`[CAJ RESPALDO] Nueva vinculacion habilitada: ${sessionId}`);
                }
                catch (error) {
                    console.error('[CAJ RESPALDO] No se pudo habilitar nueva vinculacion:', error.message);
                    sesionesDetenidas.add(sessionId);
                    cancelarReconexiones(sessionId);
                    incrementarGeneracion(sessionId);
                    sesiones.delete(sessionId);
                    try { sock.ws?.close(); } catch (_) {}
                    await persistencia.detener(sessionId).catch(() => {});
                    estados.set(sessionId, { estado: 'bloqueado', qr: null });
                    return;
                }
            }
            if (persistencia.habilitado()) {
                const anterior = respaldosPendientes.get(sessionId);
                if (anterior) clearTimeout(anterior);
                const programarRespaldo = (demoraMs, intentosRestantes) => {
                    const temporizador = setTimeout(() => {
                        respaldosPendientes.delete(sessionId);
                        if (!vigente()) return;
                        persistencia.respaldar(sessionId, folder)
                            .then(guardado => {
                                if (guardado) {
                                    console.log(`[CAJ RESPALDO] Sesion respaldada: ${sessionId}`);
                                }
                            })
                            .catch(error => {
                                console.error(`[CAJ RESPALDO] ${sessionId}: ${error.message}`);
                                if (
                                    intentosRestantes > 0 &&
                                    vigente() &&
                                    /Archivos (activos|modificados)/i.test(error.message)
                                ) {
                                    programarRespaldo(15000, intentosRestantes - 1);
                                }
                            });
                    }, demoraMs);
                    respaldosPendientes.set(sessionId, temporizador);
                };
                programarRespaldo(esNuevaVinculacion ? 10000 : 60000, 3);
            }
            control.conectar(true);
            estados.set(sessionId, {
                estado: 'conectado',
                qr: null
            });

            // CAJ_RESTAURACION_PERMISOS_IA_V2
            // La restauracion se registra como tarea para que los eventos
            // labels.association esperen a que termine y no compitan por
            // el mismo permiso en Firestore.
            const tareaRestauracion = (async () => {
                try {
                    const { db } = require('./firebase_caj');

                    if (!db) {
                        console.log(
                            `[CAJ ETIQUETA] Sin Firestore disponible; permisos IA no restaurados (${sessionId})`
                        );
                        return 0;
                    }

                    const snapChats = await db
                        .collection('conversaciones_whatsapp_caj')
                        .where('sessionId', '==', sessionId)
                        .get();

                    if (!vigente()) return 0;

                    let restaurados = 0;
                    let bloqueados = 0;

                    for (const docChat of snapChats.docs) {
                        if (!vigente()) return restaurados;

                        const datosChat = docChat.data() || {};
                        const jidChat = typeof datosChat.jid === 'string'
                            ? datosChat.jid.trim()
                            : '';

                        if (!/^\d+@(lid|s\.whatsapp\.net)$/.test(jidChat)) {
                            continue;
                        }

                        // Una orden explicita del asesor (panel/etiqueta)
                        // prevalece sobre la foto leida de Firestore.
                        if (
                            control.estadoChat(jidChat).origenLista ===
                            'explicito'
                        ) {
                            continue;
                        }

                        if (datosChat.ia_habilitada === false) {
                            await control.marcarBloqueoIA(jidChat, true);
                            bloqueados++;
                            continue;
                        }

                        const autorizado =
                            datosChat.ia_habilitada === true ||
                            (
                                typeof datosChat.expedienteId === 'string' &&
                                datosChat.expedienteId.trim().length > 0
                            );

                        if (autorizado) {
                            await control.asignarEnLista(
                                jidChat,
                                true,
                                'restauracion'
                            );
                            restaurados++;
                        }
                    }

                    console.log(
                        `[CAJ ETIQUETA] Permisos IA restaurados desde Firestore (${sessionId}): habilitados ${restaurados}, bloqueados ${bloqueados}`
                    );

                    return restaurados;
                } catch (error) {
                    console.warn(
                        '[CAJ ETIQUETA] No se pudieron restaurar permisos IA desde Firestore:',
                        error.message
                    );
                    return 0;
                }
            })();

            restauracionesPermisos.set(sessionId, tareaRestauracion);

            try {
                await tareaRestauracion;
            } finally {
                if (restauracionesPermisos.get(sessionId) === tareaRestauracion) {
                    restauracionesPermisos.delete(sessionId);
                }
            }

            if (!vigente()) return;

            void Promise.resolve()
                .then(async () => {
                    const { db } = require('./firebase_caj');

                    const consulta = await db
                        .collection('usuarios_alucilex')
                        .where('sessionIdWhatsApp', '==', sessionId)
                        .limit(3)
                        .get();

                    const activos = consulta.docs.filter(doc => {
                        const perfil = doc.data();
                        return perfil.activo === true;
                    });

                    if (activos.length !== 1) {
                        return sessionId;
                    }

                    return String(
                        activos[0].data().nombre || sessionId
                    ).trim();
                })
                .then(nombre => {
                    if (!vigente()) return;

                    console.log(
                        'WhatsApp conectado exitosamente: ' +
                        (nombre || sessionId)
                    );
                })
                .catch(error => {
                    if (!vigente()) return;

                    console.warn(
                        '[CAJ] No se pudo consultar nombre de sesion:',
                        error.message
                    );

                    console.log(
                        'WhatsApp conectado exitosamente para sesion: ' +
                        sessionId
                    );
                });

            setTimeout(() => {
                if (vigente()) {
                    conflictosConsecutivos.delete(sessionId);
                }
            }, 60000);
        }
    });

    // ========================================================
    // DEFINICIONES DE ETIQUETAS WHATSAPP BUSINESS
    // ========================================================

    sock.ev.on('labels.edit', (payload) => {
        if (!vigente()) return;

        const lista = Array.isArray(payload)
            ? payload
            : [payload];

        for (const item of lista) {
            if (item && item.id !== undefined) {
                control.editarEtiqueta(item);

                console.log(
                    `[CAJ ETIQUETA] ${item.id}: ${item.name}`
                );
            }
        }

        guardarEtiquetasSesion(
            sessionId,
            control.obtenerEtiquetas()
        );
    });

    // ========================================================
    // ASOCIACION DE ETIQUETAS A CLIENTES
    // ========================================================

    sock.ev.on('labels.association', async (payload) => {
        if (!vigente()) return;

        const eventos = Array.isArray(payload)
            ? payload
            : [payload];

        for (const evento of eventos) {
            if (!vigente()) return;

            const restauracionPendiente =
                restauracionesPermisos.get(sessionId);

            if (restauracionPendiente) {
                try {
                    await restauracionPendiente;
                } catch (_) {}

                if (!vigente()) return;
            }

            const association = evento?.association;

            if (
                !association ||
                association.type !== 'label_jid'
            ) {
                continue;
            }

            const chatId = association.chatId;
            const labelId = String(association.labelId);
            const tipoAccion = evento.type;
            console.log('[DIAG ETIQUETA]', {
                sessionId,
                chatId,
                labelId,
                tipoAccion
            });

            const conocidas = control.obtenerEtiquetas();

            if (
                tipoAccion === 'add' &&
                !conocidas.some(
                    etiqueta => String(etiqueta.id) === labelId
                )
            ) {
                control.editarEtiqueta({
                    id: labelId,
                    name: ETIQUETAS_CAJ.RECEPCION_IA
                });

                guardarEtiquetasSesion(
                    sessionId,
                    control.obtenerEtiquetas()
                );
            }

            // CAJ_PERMISO_IA_POR_ETIQUETA_V3
            // Quitar la etiqueta IA revoca el permiso (incluso explicito)
            // y sincroniza identidades vinculadas (@lid <-> @s.whatsapp.net).
            const etiquetaEvento = conocidas.find(
                etiqueta => String(etiqueta.id) === labelId
            );
            const esEtiquetaIA = etiquetaEvento
                ? evaluarAccesoPorEtiquetas([etiquetaEvento.name]).permitirIA
                : false;

            const jidsAfectados = await obtenerJidsRelacionadosFirestore(
                sessionId,
                chatId
            );

            if (!vigente()) return;

            for (const jidDestino of jidsAfectados) {
                await control.asociarEtiqueta({
                    type: tipoAccion,
                    association: {
                        ...association,
                        chatId: jidDestino
                    }
                });

                if (!vigente()) return;

                const estadoTrasEtiqueta = control.estadoChat(jidDestino);
                const etiquetaAutoriza = evaluarAccesoPorEtiquetas(
                    estadoTrasEtiqueta.etiquetasNombres
                ).permitirIA;

                let iaHabilitadaDestino = control.permitido(jidDestino);
                let persistirPermisoDestino = false;

                if (tipoAccion === 'remove') {
                    const hayEtiquetasSinNombre =
                        estadoTrasEtiqueta.etiquetasIds.some(
                            (idEtiqueta, indice) =>
                                String(estadoTrasEtiqueta.etiquetasNombres[indice]) ===
                                String(idEtiqueta)
                        );

                    if (!etiquetaAutoriza && hayEtiquetasSinNombre && !esEtiquetaIA) {
                        console.warn(
                            '[CAJ ETIQUETA] Remove con etiquetas sin nombre cargado; no se modifica el permiso IA',
                            { chatId: jidDestino }
                        );
                    } else if (!etiquetaAutoriza) {
                        if (esEtiquetaIA || !etiquetaEvento) {
                            await control.asignarEnLista(jidDestino, false);
                            await control.marcarBloqueoIA(jidDestino, true);
                            ultimosMensajesCliente.delete(jidDestino);
                            iaHabilitadaDestino = false;
                            persistirPermisoDestino = true;
                        } else {
                            iaHabilitadaDestino = control.permitido(jidDestino);
                        }
                    }
                } else if (tipoAccion === 'add') {
                    if (etiquetaAutoriza) {
                        await control.marcarBloqueoIA(jidDestino, false);
                        iaHabilitadaDestino = control.permitido(jidDestino);
                        persistirPermisoDestino = true;
                    }
                }

                if (persistirPermisoDestino) {
                    await persistirPermisoIAFirestore(
                        sessionId,
                        jidDestino,
                        iaHabilitadaDestino
                    );
                }

                console.log(
                    `[CAJ ETIQUETA] Chat: ${jidDestino} | IA: ${iaHabilitadaDestino}`
                );
            }

            if (
                tipoAccion === 'add' &&
                control.permitido(chatId)
            ) {
                const pendiente =
                    ultimosMensajesCliente.get(chatId);

                if (pendiente) {
                    ultimosMensajesCliente.delete(chatId);

                    await control.recibir(pendiente).catch(
                        error => console.error(
                            '[CAJ] Error procesando mensaje pendiente:',
                            error.message
                        )
                    );
                } else {
                    await control.recibir({
                        jid: chatId,
                        id: `init_${labelId}_${Date.now()}`,
                        delAsesor: false,
                        texto: '[INICIO_ATENCION_CAJ]',
                        tipo: 'texto'
                    }).catch(
                        error => console.error(
                            '[CAJ] Error iniciando recepcion:',
                            error.message
                        )
                    );
                }
            }
        }
    });

    // ========================================================
    // RECEPCION DE MENSAJES DE CLIENTES Y ASESORES
    // ========================================================

    sock.ev.on('messages.upsert', async (evento) => {
        if (!vigente()) return;

        const mensajes = Array.isArray(evento?.messages)
            ? evento.messages
            : [];

        for (const msg of mensajes) {
            if (!vigente()) return;

            if (!msg || !msg.message || !msg.key) {
                continue;
            }

            const senderJid = msg.key.remoteJid || '';

            // CAJ_GUARDAR_MAPEO_LID_V3
            // No modifica el JID usado por las conversaciones.
            if (senderJid.endsWith('@lid')) {
                const alternativo = String(
                    msg.key.remoteJidAlt || ''
                );

                const coincidencia = alternativo.match(
                    /^(\d{8,15})@s\.whatsapp\.net$/
                );

                if (coincidencia) {
                    // CAJ_MAPEO_NO_BLOQUEANTE_V5
                    // Firebase no detiene la recepcion de WhatsApp.
                    Promise.resolve()
                        .then(() => registrarMapeoLidTelefonoCAJ(
                            sessionId,
                            senderJid,
                            coincidencia[1]
                        ))
                        .then(() => {
                            console.log('[CAJ TELEFONO VERIFICADO]', {
                                sessionId,
                                resultado: 'Asociacion almacenada',
                                lidFinal: senderJid.split('@')[0].slice(-4),
                                telefonoFinal: coincidencia[1].slice(-4)
                            });
                        })
                        .catch(error => {
                            console.error(
                                '[CAJ TELEFONO VERIFICADO]',
                                error.message
                            );
                        });
                }
            }

            // CAJ_DIAGNOSTICO_LID_PN_V1
            // Solo diagnóstico: no modifica la identidad ni el expediente.
            if (senderJid.endsWith('@lid')) {
                const candidatos = {
                    remoteJidAlt: msg.key.remoteJidAlt,
                    participantAlt: msg.key.participantAlt
                };

                const resultado = {};

                for (const [campo, candidato] of Object.entries(candidatos)) {
                    const valor = String(candidato || '');
                    const coincide = valor.match(/^(\d+)@s\.whatsapp\.net$/);

                    resultado[campo] = coincide
                        ? 'PN disponible (termina en ' +
                          coincide[1].slice(-4) + ')'
                        : valor
                            ? 'Identificador alternativo no telefonico'
                            : 'No disponible';
                }

                console.log('[CAJ IDENTIDAD LID]', {
                    sessionId,
                    tipo: 'LID',
                    fromMe: Boolean(msg.key.fromMe),
                    ...resultado
                });
            }

            if (
                !senderJid ||
                senderJid === 'status@broadcast' ||
                senderJid.includes('@g.us')
            ) {
                continue;
            }

            const msgId =
                msg.key.id ||
                crypto.randomUUID();

            const fromMe = Boolean(msg.key.fromMe);
            console.log('[DIAG MENSAJE]', {
                sessionId,
                senderJid,
                fromMe
            });

            let {
                texto: textoEntrante,
                tipo
            } = extraerTextoMensaje(msg);

            // ====================================================
            // TRANSCRIPCION DE AUDIOS DE CLIENTES CAJ
            // ====================================================

            const contenidoMensaje =
                msg.message?.ephemeralMessage?.message ||
                msg.message?.viewOnceMessage?.message ||
                msg.message?.viewOnceMessageV2?.message ||
                msg.message;

            const esAudio =
                Boolean(contenidoMensaje?.audioMessage);

            if (esAudio && !fromMe && control.permitido(senderJid)) {
                try {
                    console.log(
                        `[CAJ AUDIO] Audio recibido de cliente: ${senderJid}`
                    );

                    const audioBuffer = await downloadMediaMessage(
                        msg,
                        'buffer',
                        {},
                        {
                            logger: pino({ level: 'silent' }),
                            reuploadRequest: sock.updateMediaMessage.bind(sock)
                        }
                    );

                    if (!vigente()) return;

                    if (audioBuffer.length > 15 * 1024 * 1024) {
                        throw new Error(
                            'Audio superior al limite permitido de 15 MB'
                        );
                    }

                    const mime =
                        contenidoMensaje.audioMessage.mimetype || '';

                    let formato = 'ogg';

                    if (mime.includes('mpeg')) {
                        formato = 'mp3';
                    } else if (mime.includes('mp4')) {
                        formato = 'm4a';
                    } else if (mime.includes('wav')) {
                        formato = 'wav';
                    } else if (mime.includes('webm')) {
                        formato = 'webm';
                    }

                    const transcripcion = await transcribirAudioCAJ(
                        audioBuffer,
                        formato
                    );

                    if (!vigente()) return;

                    textoEntrante =
                        `[TRANSCRIPCION DE AUDIO WHATSAPP]\n${transcripcion}`;

                    tipo = 'texto';

                    console.log(
                        `[CAJ AUDIO] Transcripcion completada para ${senderJid}`
                    );

                } catch (error) {
                    console.error(
                        `[CAJ AUDIO] Error procesando audio de ${senderJid}:`,
                        error.response?.data?.error?.message ||
                        error.message
                    );

                    // Se mantiene como multimedia sin transcribir.
                    // El controlador la marcara pendiente de revision.
                    textoEntrante = '';
                    tipo = 'multimedia';
                }
            }


            // ============================================
            // DOCUMENTOS WHATSAPP -> FIREBASE STORAGE
            // ============================================

            const contenidoAdjunto =
                msg.message?.ephemeralMessage?.message ||
                msg.message?.viewOnceMessage?.message ||
                msg.message?.viewOnceMessageV2?.message ||
                msg.message;

            const archivoAdjunto =
                contenidoAdjunto?.documentMessage ||
                contenidoAdjunto?.imageMessage;

            if (
                archivoAdjunto &&
                !fromMe &&
                control.permitido(senderJid)
            ) {
                try {
                    const expedienteId =
                        await control.obtenerExpedienteParaDocumento(
                            senderJid
                        );

                    if (!vigente()) return;

                    const mimeType = String(
                        archivoAdjunto.mimetype || ''
                    ).split(';')[0].trim().toLowerCase();

                    const tiposPermitidos = [
                        'image/jpeg',
                        'image/png',
                        'image/webp',
                        'application/pdf',
                        'application/msword',
                        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
                    ];

                    if (!tiposPermitidos.includes(mimeType)) {
                        throw new Error(
                            `Tipo de archivo no admitido: ${mimeType}`
                        );
                    }

                    const archivoBuffer = await downloadMediaMessage(
                        msg,
                        'buffer',
                        {},
                        {
                            logger: pino({ level: 'silent' }),
                            reuploadRequest:
                                sock.updateMediaMessage.bind(sock)
                        }
                    );

                    if (!vigente()) return;

                    const nombreDocWhatsApp =
                        archivoAdjunto.fileName ||
                        `WhatsApp_${msgId}`;

                    const documentoGuardado = await guardarDocumentoCAJ({
                        expedienteId,
                        sessionId,
                        mensajeId: msgId,
                        buffer: archivoBuffer,
                        mimeType,
                        nombreArchivo: nombreDocWhatsApp
                    });

                    if (!vigente()) return;

                    let documento = {
                        ...documentoGuardado,
                        mime_type: mimeType,
                        origen: 'whatsapp'
                    };

                    try {
                        const analisis = await analizarDocumento(
                            archivoBuffer,
                            mimeType,
                            nombreDocWhatsApp
                        );
                        documento = {
                            ...documento,
                            ...analisis,
                            nombre_archivo: nombreDocWhatsApp,
                            mime_type: mimeType,
                            origen: 'whatsapp',
                            clasificacion_ia: analisis.tipo_documento || 'analizado',
                            estado_analisis: 'analizado'
                        };
                    } catch (errAnalisis) {
                        console.error(
                            '[CAJ DOCUMENTOS] Guardado sin análisis IA inmediato:',
                            errAnalisis.message
                        );
                        documento.estado_analisis = 'pendiente_analisis';
                    }

                    if (!vigente()) return;

                    await control.registrarDocumento(
                        senderJid,
                        documento
                    );

                    console.log(
                        `[CAJ DOCUMENTOS] Archivo guardado${documento.convertido_a_pdf ? ' y convertido a PDF' : ''} en expediente ${expedienteId}`
                    );

                    continue;

                } catch (error) {
                    console.error(
                        '[CAJ DOCUMENTOS] Error guardando archivo:',
                        error.message
                    );

                    // Conservar la recepción como multimedia
                    // pendiente de revisión si ocurre un error.
                }
            }


            const timestampBot =
                envioBotReciente.get(senderJid) || 0;

            const tieneEncabezadoBot =
                textoEntrante.startsWith('🏛️ *') ||
                textoEntrante.startsWith(
                    '🤖 Sistema AlucineLex'
                );

            // CAJ_IDENTIFICAR_BOT_POR_TEXTO_V1
            const ultimoBot = textosEnviadosPorBot.get(senderJid);
            const coincideTextoBot =
                fromMe &&
                ultimoBot &&
                Date.now() - ultimoBot.fecha >= 0 &&
                Date.now() - ultimoBot.fecha < 20000 &&
                textoEntrante === ultimoBot.texto;

            const esMensajeDelBot =
                idsEnviadosPorBot.has(msgId) ||
                coincideTextoBot ||
                (fromMe && tieneEncabezadoBot) ||
                (
                    fromMe &&
                    Date.now() - timestampBot < 2500 &&
                    tieneEncabezadoBot
                );

            if (esMensajeDelBot) {
                control.registrarIdPropio(msgId);
                continue;
            }

            const delAsesor = fromMe;

            const numeroRemitente =
                normalizarTelefono(senderJid);

            console.log(
                `[CAJ WHATSAPP] Mensaje recibido de ${delAsesor ? 'ASESOR' : 'CLIENTE'}: ${numeroRemitente}`
            );

            // CAJ_NUMERO_REAL_LID_V1
            // No convertir el identificador LID en telefono.
            const telefonoAlternativo = String(
                msg.key.remoteJidAlt || ''
            );

            const telefonoVerificado =
                senderJid.endsWith('@lid') &&
                /^\d{8,15}@s\.whatsapp\.net$/.test(telefonoAlternativo)
                    ? telefonoAlternativo.split('@')[0]
                    : senderJid.endsWith('@s.whatsapp.net') &&
                      /^\d{8,15}@s\.whatsapp\.net$/.test(senderJid)
                        ? senderJid.split('@')[0]
                        : '';

            const mensajeNormalizado = {
                telefonoVerificado,
                jid: senderJid,
                id: msgId,
                delAsesor,
                texto: textoEntrante,
                tipo
            };

            if (!delAsesor && textoEntrante) {
                ultimosMensajesCliente.set(
                    senderJid,
                    mensajeNormalizado
                );
            }

            try {
                const resultado = await control.recibir(
                    mensajeNormalizado
                );

                if (resultado?.respondido) {
                    ultimosMensajesCliente.delete(senderJid);

                    console.log(
                        `[CAJ IA] Respuesta enviada a ${numeroRemitente}`
                    );
                } else if (resultado?.silencioso) {
                    console.log(
                        `[CAJ IA] Analisis silencioso para ${numeroRemitente}`
                    );
                } else if (resultado?.ignorado) {
                    console.log(
                        `[CAJ IA] Chat pendiente de etiqueta: ${numeroRemitente}`
                    );
                }
            } catch (error) {
                console.error(
                    `[CAJ IA] Error procesando mensaje ${numeroRemitente}:`,
                    error.message
                );
            }
        }
    });

    // ========================================================
    // REGISTRO DE LA SESION
    // ========================================================

    if (
        sesionesDetenidas.has(sessionId) ||
        generacionActual(sessionId) !== generacion
    ) {
        try {
            sock.ws?.close();
        } catch (error) {
            console.warn(
                '[CAJ BAILEYS] Error cerrando socket cancelado:',
                error.message
            );
        }

        return null;
    }

    sesiones.set(sessionId, sock);

    return sock;
}

// ============================================================
// CONSULTAR ESTADO DE SESION
// ============================================================

function obtenerEstadoSesion(
    sessionId
) {
    return estados.get(sessionId) || {
        estado: 'no_iniciado',
        qr: null
    };
}

// ============================================================
// DESVINCULACION VOLUNTARIA
// ============================================================

async function desconectarSesion(
    sessionId
) {
    const desconexionExistente =
        desconexionesPendientes.get(sessionId);

    if (desconexionExistente) {
        return desconexionExistente;
    }

    sesionesDetenidas.add(sessionId);
    incrementarGeneracion(sessionId);
    cancelarReconexiones(sessionId);
    cancelarReintentoBloqueo(sessionId);

    const sock = sesiones.get(sessionId);
    sesiones.delete(sessionId);

    const control = controles.get(sessionId);

    if (control) {
        control.conectar(false);
    }

    estados.set(sessionId, {
        estado: 'desconectado',
        qr: null
    });

    if (!sock) {
        if (persistencia.habilitado()) {
            await persistencia.revocar(sessionId);
            await persistencia.detener(sessionId);
        }
        return false;
    }

    const operacion = (async () => {
        // Revocar ANTES del logout evita restaurar credenciales antiguas.
        await persistencia.revocar(sessionId);
        await sock.logout();
        const pendiente = respaldosPendientes.get(sessionId);
        if (pendiente) clearTimeout(pendiente);
        respaldosPendientes.delete(sessionId);
        await persistencia.detener(sessionId);

        const folder = path.join(authDir, sessionId);

        if (fs.existsSync(folder)) {
            fs.rmSync(folder, {
                recursive: true,
                force: true
            });
        }

        conflictosConsecutivos.delete(sessionId);

        console.log(
            `[CAJ BAILEYS] Sesion desvinculada voluntariamente: ${sessionId}`
        );

        return true;
    })();

    desconexionesPendientes.set(
        sessionId,
        operacion
    );

    try {
        return await operacion;
    } finally {
        if (
            desconexionesPendientes.get(sessionId) ===
            operacion
        ) {
            desconexionesPendientes.delete(sessionId);
        }
    }
}

// ============================================================
// ENVIO MANUAL DE MENSAJES DESDE EL DASHBOARD
// ============================================================

async function enviarMensaje(
    sessionId,
    numero,
    texto
) {
    const sock = sesiones.get(sessionId);

    if (
        !sock ||
        estados.get(sessionId)?.estado !== 'conectado'
    ) {
        throw new Error(
            'Sesion de WhatsApp no conectada'
        );
    }

    const jid = formatearJid(numero);

    if (!jid) {
        throw new Error(
            'Numero de WhatsApp invalido'
        );
    }

    const enviado = await sock.sendMessage(
        jid,
        { text: texto }
    );

    const control = obtenerOCrearControl(sessionId);

    if (control && control.permitido(jid)) {
        await control.recibir({
            jid,
            id: enviado?.key?.id ||
                `asesor_web_${Date.now()}`,
            delAsesor: true,
            texto,
            tipo: 'texto'
        }).catch(error => {
            console.error(
                '[CAJ] Error registrando mensaje manual:',
                error.message
            );
        });
    }

    return enviado;
}

// ============================================================
// ACTIVACION Y REACTIVACION DE IA POR CLIENTE
// ============================================================

async function activarIAEnChat(
    sessionId,
    numero,
    activar = true,
    dispararSaludo = false,
    soloSiHayPendiente = false,
    impulsarEntrevista = false
) {
    const control = obtenerOCrearControl(sessionId);

    const valorTexto = String(numero || '').trim();
    const jid = /^\d+@(lid|s\.whatsapp\.net)$/.test(valorTexto)
        ? valorTexto
        : formatearJid(valorTexto);

    if (!jid) {
        throw new Error(
            'Numero de telefono no valido'
        );
    }

    await control.asignarEnLista(
        jid,
        activar,
        'explicito'
    );

    // CAJ_PERMISO_IA_PERSISTENTE_V2
    // La activacion/desactivacion explicita queda en RAM y Firestore.
    await control.marcarBloqueoIA(jid, !activar);

    await persistirPermisoIAFirestore(sessionId, jid, Boolean(activar));

    let resultadoImpulso = null;

    if (
        activar &&
        dispararSaludo &&
        control.permitido(jid)
    ) {
        const pendiente =
            ultimosMensajesCliente.get(jid);

        if (pendiente) {
            ultimosMensajesCliente.delete(jid);

            await control.recibir(pendiente);
            resultadoImpulso = {
                enviado: true,
                origen: 'mensaje_pendiente'
            };
        } else if (
            impulsarEntrevista &&
            typeof control.continuarEntrevista === 'function'
        ) {
            // CAJ_IMPULSAR_PREGUNTA_INICIAR_IA_V1
            // Si no hay mensaje en RAM tras un reinicio/despliegue,
            // envia de inmediato la siguiente pregunta pendiente.
            resultadoImpulso = await control.continuarEntrevista(jid);
        } else if (!soloSiHayPendiente) {
            await control.recibir({
                jid,
                id: `lista_caj_${Date.now()}`,
                delAsesor: false,
                texto: '[INICIO_ATENCION_CAJ]',
                tipo: 'texto'
            });
            resultadoImpulso = {
                enviado: true,
                origen: 'inicio_atencion'
            };
        }
    }

    return {
        ...control.estadoChat(jid),
        impulsoEntrevista: resultadoImpulso
    };
}

// ============================================================
// APAGADO ORDENADO
// ============================================================

// CAJ_APAGADO_ORDENADO_V1
// Libera leases en Firestore y cierra sockets cuando Render
// envia SIGTERM/SIGINT, evitando bloqueos de 90s al desplegar.
async function detenerTodasLasSesiones() {
    const ids = new Set([
        ...sesiones.keys(),
        ...iniciosPendientes.keys(),
        ...reconexionesPendientes.keys(),
        ...reintentosBloqueo.keys()
    ]);

    for (const sessionId of ids) {
        sesionesDetenidas.add(sessionId);
        incrementarGeneracion(sessionId);
        cancelarReconexiones(sessionId);
        cancelarReintentoBloqueo(sessionId);

        const sock = sesiones.get(sessionId);
        sesiones.delete(sessionId);

        const control = controles.get(sessionId);

        if (control) {
            try {
                control.conectar(false);
            } catch (_) {}
        }

        const respaldoPendiente = respaldosPendientes.get(sessionId);
        if (respaldoPendiente) clearTimeout(respaldoPendiente);
        respaldosPendientes.delete(sessionId);

        try {
            sock?.ws?.close();
        } catch (_) {}

        try {
            await persistencia.detener(sessionId);
        } catch (error) {
            console.error(
                `[CAJ LEASE] No se pudo liberar ${sessionId} al apagar:`,
                error.message
            );
        }
    }

    return ids.size;
}

// ============================================================
// EXPORTACIONES UTILIZADAS POR SERVER.JS
// ============================================================

module.exports = {
    iniciarSesion,
    obtenerEstadoSesion,
    desconectarSesion,
    enviarMensaje,
    activarIAEnChat,
    obtenerOCrearControl,
    detenerTodasLasSesiones
};