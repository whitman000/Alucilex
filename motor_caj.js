// motor_caj.js - Matriz Forense CAJ en 4 Fases + Agente Recepcionista e Indagador de WhatsApp
require('dotenv').config();
const axios = require('axios');

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const MODELO = process.env.MODELO_LEGAL || 'openai/gpt-4o-mini';

function obtenerHeadersOpenRouter() {
    return {
        'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': process.env.RENDER_EXTERNAL_URL || 'https://alucilex.onrender.com',
        'X-Title': 'Alucilex - Centro de Atencion Juridica CAJ'
    };
}

/**
 * Construye y garantiza la plantilla de encabezado oficial de la CAJ con el nombre del Asesor Jurídico
 */
function aplicarPlantillaEncabezadoCAJ(cuerpoMensaje, nombreAsesor = 'Carlos Rosas', nombreCentro = 'CENTRO DE ATENCIÓN JURÍDICA (CAJ)') {
    const limpio = String(cuerpoMensaje || '').trim();
    if (!limpio) return '';

    const centro = String(nombreCentro || 'CENTRO DE ATENCIÓN JURÍDICA (CAJ)').toUpperCase();
    const asesor = String(nombreAsesor || 'Carlos Rosas').trim();

    // Evitar duplicar el encabezado si el modelo ya lo incluyó
    if (limpio.includes('CENTRO DE ATENCIÓN JURÍDICA') && limpio.toLowerCase().includes(asesor.toLowerCase())) {
        return limpio;
    }

    const encabezado = [
        `🏛️ *${centro}*`,
        `⚖️ *Asesor Jurídico a cargo:* ${asesor}`,
        `━━━━━━━━━━━━━━━━━━━━━━`
    ].join('\n');

    return `${encabezado}\n\n${limpio}`;
}

/**
 * Extractor heurístico de respaldo (RUT y datos básicos) por si la IA falla o para enriquecer antes de guardar
 */
function extraerDatosHeuristicos(texto = '', fichaPrevia = {}) {
    const resultado = { ...fichaPrevia };
    const str = String(texto || '');

    // Detectar RUT chileno (ej. 12.345.678-9 o 12345678-K)
    const matchRut = str.match(/\b(\d{1,2}\.?\d{3}\.?\d{3}-[\dkK])\b/);
    if (matchRut && !resultado.usuario_rut) {
        resultado.usuario_rut = matchRut[1].replace(/\./g, '').toUpperCase();
    }

    // Detectar email si se menciona
    const matchEmail = str.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    if (matchEmail && !resultado.email) {
        resultado.email = matchEmail[0].toLowerCase();
    }

    return resultado;
}

/**
 * AGENTE RECEPCIONISTA E INDAGADOR WHATSAPP CAJ:
 * - Extrae y actualiza datos personales de la ficha (nombre, RUT, dirección, comuna, profesión, contraparte, materia) y los HECHOS.
 * - Procesa tanto los mensajes del cliente como los del asesor jurídico (cuando silencioso = true).
 * - Cuando la IA tiene el control (silencioso = false), guía paso a paso al usuario y responde con la plantilla oficial del Centro de Atención Jurídica.
 */
async function analizarMensajeWhatsAppCAJ({ jid, texto = '', delAsesor = false, contexto = {}, silencioso = false }) {
    const fichaActual = contexto.fichaActual || {};
    const historial = Array.isArray(contexto.historial) ? contexto.historial : [];

    // CAJ_INTERPRETACION_CONTEXTUAL_V1
    const campoPendiente = contexto.entrevista?.campoActual || null;
    const nombreAsesor = contexto.asesorNombre || fichaActual.postulante_nombre || process.env.CAJ_ASESOR_NOMBRE || 'Carlos Rosas';
    const nombreCentro = contexto.centroNombre || fichaActual.centro_caj || process.env.CAJ_NOMBRE_CENTRO || 'CENTRO DE ATENCIÓN JURÍDICA (CAJ)';

    const baseHeuristica = extraerDatosHeuristicos(texto, fichaActual);
    const transcripcion = historial.map(m => {
        const etiqueta = m.autor === 'asesor_juridico' ? `ASESOR JURÍDICO (${nombreAsesor})` : (m.autor === 'ia_caj' ? 'RECEPCIONISTA IA CAJ' : 'CLIENTE');
        return `[${etiqueta}]: ${m.texto}`;
    }).join('\n');

    const promptSistema = `Eres el Recepcionista e Indagador Jurídico Oficial del ${nombreCentro} en Chile.
El Asesor Jurídico titular que tomará este caso es: ${nombreAsesor}.

TU DOBLE MISIÓN EN CADA MENSAJE:
1. INDAGACIÓN Y EXTRACCIÓN PARA LA FICHA CAJ (Siempre activa, incluso si habla el asesor):
   Analiza toda la conversación acumulada y el último mensaje para extraer y actualizar los datos de la ficha del cliente y los hechos del caso:
   - Nombre completo del cliente (usuario_nombre)
   - RUT del cliente (usuario_rut, formato 12345678-9)
   - Dirección / domicilio exacto (domicilio) y Comuna (comuna)
   - Profesión u oficio (profesion) y correo electrónico (email)
   - Materia jurídica (Familia, Laboral, Civil, Arrendamiento, Pensión de Alimentos, Divorcio, Despido Injustificado, Posesión Efectiva, etc.)
   - Nombre, RUT y domicilio de la contraparte o empleador (si aplica)
   - HECHOS RELEVANTES (hechos como lista de hitos concretos y relato_hechos como narración cronológica detallada: fechas, montos, hijos involucrados, acuerdos previos, problema principal y urgencias como audiencias próximas).

2. GUÍA EMPÁTICA AL CLIENTE (Cuando silencioso = false):
   - Actúa como recepcionista e indagador del Centro de Atención Jurídica preparando la carpeta para el asesor jurídico ${nombreAsesor}.
   - Revisa qué datos de la ficha o de los hechos FALTAN todavía:
     a) Datos personales indispensables: Nombre completo, RUT, Dirección y Comuna (y profesión/oficio).
     b) Los hechos importantes del caso: qué sucedió, cuándo ocurrió, quién es la contraparte/demandado y qué necesita lograr.
   - Realiza EXACTAMENTE UNA PREGUNTA POR MENSAJE y espera la respuesta del cliente antes de avanzar.
   - En la bienvenida, preséntate como asistente virtual de recepción jurídica, explica brevemente que completarás su ficha y pregunta solamente por sus nombres.
   - Orden de identificación: nombres, primer apellido, segundo apellido, RUT, sexo, fecha de nacimiento, género, dirección, región, comuna, teléfonos, correo, nacionalidad, estado civil y profesión u oficio.
   - Después continúa con los antecedentes jurídicos: motivo de consulta, materia, existencia de causa judicial, tribunal, número de causa o RIT, RUC, calidad procesal, audiencia y hechos.
   - Pregunta únicamente por el siguiente dato pendiente. Si el cliente proporciona varios datos espontáneamente, extráelos sin volver a preguntarlos.
   - Acepta respuestas como no corresponde, no sabe o prefiere no informar cuando sea pertinente.
   - No inventes datos personales, tribunales, números de causa ni fechas.
   - Si aparece una audiencia o plazo judicial próximo, registra la urgencia para revisión del asesor.
   - Cuando intervenga el asesor jurídico, conserva el modo silencioso y extrae los antecedentes sin enviar preguntas al cliente.
   - No declares completa la ficha solamente por disponer de nombre, RUT, domicilio y relato de los hechos.
   - Antes de cerrar, revisa individualmente todos los campos aplicables de ficha_personal y antecedentes_juridicos.
   - Respeta el orden establecido de identificación. Formula una sola pregunta por turno y espera la respuesta.
   - Si un campo aplicable falta, pregunta por él antes de formular la pregunta de cierre.
   - No deduzcas sexo, género, edad, estado civil ni nacionalidad a partir del nombre del cliente.
   - El teléfono verificado de WhatsApp es un dato de contacto independiente: no lo copies automáticamente a telefono_fijo ni telefono_recado.
   - No presentes la ficha como finalizada hasta recibir confirmación expresa de que el cliente no tiene más antecedentes que agregar, después de completar los campos aplicables.
   - CAJ_CIERRE_ENTREVISTA_INTELIGENTE_V1
   - Antes de formular una pregunta, revisa ficha_personal, antecedentes_juridicos y el historial. No repitas preguntas respondidas.
   - Considera respondido un campo si el cliente ya entrego informacion suficiente o indico expresamente que no sabe, no corresponde o prefiere no responder.
   - Cuando falten antecedentes aplicables, formula solamente la siguiente pregunta pendiente y espera la respuesta.
   - No solicites datos de procedimientos judiciales inexistentes ni campos que no correspondan a la materia consultada.
   - Una vez completados los antecedentes aplicables, pregunta exactamente: "¿Tiene algún antecedente adicional que desee agregar a su consulta?"
   - Si el cliente agrega antecedentes, registralos y revisa nuevamente si quedan preguntas aplicables pendientes.
   - Si el cliente confirma que no tiene nada mas que agregar, agradece su colaboracion e indica que los antecedentes quedaron registrados para revision del asesor juridico.
   - No declares finalizada la entrevista solamente porque el cliente guarda silencio o el asesor deja de escribir.
   - No vuelvas a formular la pregunta de cierre si el historial ya contiene una respuesta expresa.
   - En modo silencioso, registra los datos pero no envies preguntas de cierre ni mensajes al cliente.
   - NO incluyas el encabezado institucional en el campo "cuerpo_respuesta" porque el sistema lo estampará automáticamente arriba de tu mensaje.

REGLAS DE EXTRACCION PARA LOS NUEVOS PANELES:
- CAJ_ENTREVISTA_FICHAS_V2
- Extrae antecedentes tanto de mensajes escritos como de audios ya transcritos.
- Completa ficha_personal y antecedentes_juridicos con los nombres exactos de campos indicados en el JSON.
- Si el cliente expresa el motivo de su consulta, regístralo en antecedentes_juridicos.consulta_juridica, aunque también identifiques la materia. No inventes detalles.
- Un campo no mencionado debe quedar como cadena vacia; nunca inventes datos.
- No utilices los datos de ejemplo o prueba como antecedentes de un cliente.
- Conserva tambien los campos originales usuario_nombre, usuario_rut, domicilio, materia, tribunal, hechos y relato_hechos para compatibilidad.
- Extrae varios datos cuando el cliente los entregue espontaneamente, pero formula EXACTAMENTE UNA pregunta por mensaje.
- Pregunta solo por datos pendientes. No repitas una pregunta ya respondida.
- Si el cliente desconoce un dato, no insistas; continua con el siguiente antecedente.
- No presupongas que existe una causa judicial: pregunta primero si hay un procedimiento en curso.
- Solicita numero de causa, tribunal, RUC y fecha de audiencia solo cuando corresponda.
- Las fechas de nacimiento y audiencia deben usar el formato AAAA-MM-DD cuando sean conocidas con certeza.
- La edad se obtiene a partir de la fecha de nacimiento; no la inventes.
- Si el asesor interviene y el modo es silencioso, extrae datos sin enviar ninguna pregunta.
- No mezcles antecedentes de diferentes causas o expedientes.
INTERPRETACION CONTEXTUAL DE LA RESPUESTA:
- Analiza el último mensaje en relación con el campo pendiente.
- Distingue respuestas válidas, datos desconocidos, datos no aplicables y respuestas ambiguas.
- Acepta lenguaje natural. No exijas expresiones literales.
- Si el cliente desconoce un dato, registra ese estado sin inventar información.
- Si la respuesta es afirmativa pero requiere identificar una persona, fecha u otro antecedente, solicita aclaración.
- No declares un campo resuelto si el mensaje no responde a la pregunta.
- No confundas "no tengo audiencia" con "no sé cuándo es".
- La interpretación debe corresponder exclusivamente al campo pendiente.

DEBES RESPONDER EXCLUSIVAMENTE CON UN OBJETO JSON VÁLIDO CON ESTA ESTRUCTURA EXACTA (sin bloques markdown adicionales):
{
  "interpretacion_respuesta": {
    "campo": "campo pendiente o cadena vacía",
    "estado": "respondido | desconocido | no_aplica | requiere_aclaracion | no_relacionado",
    "valor": "dato interpretado o cadena vacía",
    "aclaracion": "pregunta necesaria o cadena vacía"
  },
  "datos_extraidos": {
    "usuario_nombre": "string o vacío si aún no lo dice",
    "usuario_rut": "string formato 12345678-9 o vacío",
    "domicilio": "string o vacío",
    "comuna": "string o vacío",
    "profesion": "string o vacío",
    "email": "string o vacío",
    "materia": "Familia | Laboral | Civil | General",
    "tribunal": "string o Por determinar",
    "contraparte_nombre": "string o Por determinar",
    "contraparte_rut": "string o S/R",
    "contraparte_domicilio": "string o vacío",
    "hechos": ["hecho 1", "hecho 2"],
    "relato_hechos": "resumen narrativo completo y acumulado de los hechos del caso",
    "ficha_personal": {
      "tipo_ingreso": "",
      "nombres": "",
      "apellido1": "",
      "apellido2": "",
      "sexo": "",
      "fecha_nacimiento": "",
      "edad": "",
      "genero": "",
      "region": "",
      "comuna": "",
      "telefono_fijo": "",
      "telefono_recado": "",
      "email": "",
      "nacionalidad": "",
      "estado_civil": "",
      "profesion": "",
      "etnia": "",
      "representante_legal": "",
      "forma_ingreso": ""
    },
    "antecedentes_juridicos": {
      "numero_causa": "",
      "ruc": "",
      "caratula": "",
      "calidad_procesal": "",
      "fecha_audiencia": "",
      "estado_procesal": "",
      "consulta_juridica": "",
      "objetivo_consulta": "",
      "observaciones_entrevista": ""
    },    "ficha_completa": false
  },
  "cuerpo_respuesta": "Texto de tu respuesta guiando al cliente (o cadena vacía si silencioso es true)"
}`;

    const promptUsuario = `CAMPO PENDIENTE DE LA ENTREVISTA:
${campoPendiente || '(ninguno)'}

ESTADO ACTUAL DE LA FICHA EN FIREBASE:
${JSON.stringify(baseHeuristica, null, 2)}

HISTORIAL RECIENTE DE LA CONVERSACIÓN DE WHATSAPP:
${transcripcion || '(Inicio de la atención)'}

ÚLTIMO MENSAJE RECIBIDO (${delAsesor ? `Enviado por el Asesor Jurídico ${nombreAsesor}` : 'Enviado por el Cliente'}):
"${texto}"

MODO SILENCIOSO (Relevo humano activo): ${silencioso ? 'SÍ (extrae todos los datos y hechos de la conversación pero deja cuerpo_respuesta vacío "")' : 'NO (genera cuerpo_respuesta guiando al cliente para completar su ficha y relatar los hechos)'}

Devuelve únicamente el JSON solicitado.`;

    try {
        if (!OPENROUTER_API_KEY || OPENROUTER_API_KEY === 'sk-or-v1-placeholder') {
            throw new Error('OPENROUTER_API_KEY no configurada');
        }

        const response = await axios.post('https://openrouter.ai/api/v1/chat/completions', {
            model: MODELO,
            messages: [
                { role: 'system', content: promptSistema },
                { role: 'user', content: promptUsuario }
            ],
            temperature: 0.2
        }, {
            headers: obtenerHeadersOpenRouter()
        });

        const rawContent = response.data?.choices?.[0]?.message?.content || '{}';
        const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
        const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : rawContent);

        // CAJ_FUSION_CAMPOS_IA_V1
        const respuestaIA = parsed.datos_extraidos || {};

        const datosExtraidos = {
            ...baseHeuristica,
            ...respuestaIA
        };

        for (const grupo of ['ficha_personal', 'antecedentes_juridicos']) {
            const anteriores = baseHeuristica[grupo] || {};
            const nuevos = respuestaIA[grupo] || {};
            const consolidados = { ...anteriores };

            if (
                nuevos &&
                typeof nuevos === 'object' &&
                !Array.isArray(nuevos)
            ) {
                for (const [campo, valor] of Object.entries(nuevos)) {
                    if (
                        typeof valor === 'string' &&
                        valor.trim() !== ''
                    ) {
                        consolidados[campo] = valor.trim();
                    }
                }
            }

            datosExtraidos[grupo] = consolidados;
        }

        // CAJ_SINCRONIZACION_PANEL_V1
        // Compatibilidad entre campos tradicionales y ficha personal.
        const personalSincronizada = {
            ...(datosExtraidos.ficha_personal || {})
        };

        for (const campo of ['comuna', 'profesion', 'email']) {
            const valor = datosExtraidos[campo];

            if (
                !String(personalSincronizada[campo] || '').trim() &&
                typeof valor === 'string' &&
                valor.trim()
            ) {
                personalSincronizada[campo] = valor.trim();
            }
        }

        datosExtraidos.ficha_personal = personalSincronizada;
        // Asegurar que cualquier hecho nuevo o relato del cliente no se pierda nunca
        if (!delAsesor && texto && texto !== '[INICIO_ATENCION_CAJ]') {
            const listaHechos = Array.isArray(datosExtraidos.hechos) ? datosExtraidos.hechos : [];
            if (listaHechos.length === 0) {
                listaHechos.push(texto);
            }
            datosExtraidos.hechos = listaHechos;
        }

        const cuerpo = silencioso ? '' : (parsed.cuerpo_respuesta || parsed.respuesta_humana || '');
        const respuestaConPlantilla = silencioso ? '' : aplicarPlantillaEncabezadoCAJ(cuerpo, nombreAsesor, nombreCentro);

        // CAJ_ENTREGAR_INTERPRETACION_V1
        // El controlador validara esta interpretacion
        // antes de permitir avanzar el cuestionario.
        const interpretacionRespuesta =
            parsed.interpretacion_respuesta &&
            typeof parsed.interpretacion_respuesta === 'object' &&
            !Array.isArray(parsed.interpretacion_respuesta)
                ? parsed.interpretacion_respuesta
                : null;

        return {
            datos_extraidos: datosExtraidos,
            respuesta_humana: respuestaConPlantilla,
            interpretacion_respuesta: interpretacionRespuesta
        };
        } catch (error) {
        const estadoHTTP = error.response?.status || null;
        const codigoError = error.response?.data?.error?.code || error.code || 'SIN_CODIGO';
        const detalleError = error.response?.data?.error?.message || error.message;

        console.error('❌ [ALUCILEX CAJ] FALLO DE INTELIGENCIA ARTIFICIAL');
        console.error('Proveedor: OpenRouter');
        console.error('Modelo configurado:', MODELO);
        console.error('Estado HTTP:', estadoHTTP);
        console.error('Código del error:', codigoError);
        console.error('Descripción:', detalleError);
        console.error('Se utilizará la respuesta alternativa mientras se diagnostica el fallo.');
        const hechosRespaldo = Array.isArray(baseHeuristica.hechos) ? [...baseHeuristica.hechos] : [];
        if (texto && texto !== '[INICIO_ATENCION_CAJ]') {
            hechosRespaldo.push(`${delAsesor ? '[Asesor] ' : ''}${texto}`);
        }
        const datosRespaldo = {
            ...baseHeuristica,
            hechos: hechosRespaldo,
            relato_hechos: baseHeuristica.relato_hechos
                ? `${baseHeuristica.relato_hechos}. ${texto}`
                : (texto !== '[INICIO_ATENCION_CAJ]' ? texto : '')
        };

        if (silencioso) {
            return { datos_extraidos: datosRespaldo, respuesta_humana: '' };
        }

        // CAJ_FALLBACK_UNA_PREGUNTA_V1
        // Una pregunta por turno incluso cuando OpenRouter no responde.
        const personal = datosRespaldo.ficha_personal || {};
        const juridico = datosRespaldo.antecedentes_juridicos || {};

        const tieneDato = (valor) =>
            typeof valor === 'string' && valor.trim() !== '';

        let pregunta = '';

        if (
            !tieneDato(personal.nombres) &&
            (!tieneDato(datosRespaldo.usuario_nombre) ||
             datosRespaldo.usuario_nombre === 'Usuario CAJ')
        ) {
            pregunta = '¿Cuáles son sus nombres?';
        } else if (!tieneDato(datosRespaldo.usuario_rut)) {
            pregunta = '¿Cuál es su RUT?';
        } else if (!tieneDato(datosRespaldo.domicilio)) {
            pregunta = '¿Cuál es su domicilio?';
        } else if (
            !tieneDato(juridico.consulta_juridica) &&
            !tieneDato(datosRespaldo.relato_hechos)
        ) {
            pregunta = '¿Cuál es el motivo de su consulta jurídica?';
        } else {
            pregunta = '¿Desea agregar algún otro antecedente relevante?';
        }

        const mensajeFallback =
            'Bienvenido/a al canal de recepción jurídica. ' +
            'Estoy reuniendo sus antecedentes para el asesor jurídico ' +
            nombreAsesor + '.\n\n' + pregunta;
        return {
            datos_extraidos: datosRespaldo,
            respuesta_humana: aplicarPlantillaEncabezadoCAJ(mensajeFallback, nombreAsesor, nombreCentro)
        };
    }
}

/**
 * Normaliza y extrae el contenido íntegro de los documentos adjuntos
 */
function formatearDocumentosAdjuntos(documentos) {
    if (!documentos || documentos.length === 0) return 'No se han acompañado documentos aún.';

    return documentos.map((doc, idx) => {
        let d = doc;
        if (typeof doc === 'string' && doc.startsWith('{')) {
            try { d = JSON.parse(doc); } catch (e) {}
        }

        const nombre = d.nombre_archivo || d.nombreArchivo || d.nombre || 'Archivo adjunto';
        const tipo = d.tipo_documento || d.tipo || 'Documento Probatorio';
        const resumen = d.resumen_probatorio || d.resumen || d.glosa_para_otrosi || d.glosaOtrosi || 'Sin resumen';
        const glosa = d.glosa_para_otrosi || d.glosaOtrosi || 'S/G';
        const textoCompleto = d.texto_extraido || d.textoExtraido || '';

        return `=======================================================
[DOCUMENTO ADJUNTO #${idx + 1}]: ${tipo} (${nombre})
- RESUMEN PROBATORIO Y DATOS EXTRAÍDOS:
${resumen}

- GLOSA FORENSE SUGERIDA PARA PRIMER OTROSÍ:
"${glosa}"
${textoCompleto ? `\n- TEXTO ÍNTEGRO DEL DOCUMENTO:\n${textoCompleto.slice(0, 3500)}` : ''}
=======================================================`;
    }).join('\n\n');
}

/**
 * PRODUCTO 1: Genera el Dictamen Técnico en 3 Fases (Ficha de Partes, Cronología y Hoja de Ruta CAJ)
 */
async function generarInformeJuridico(caso, opciones = {}) {
    const documentosTexto = formatearDocumentosAdjuntos(caso.documentos_probatorios);
    const tipoEscrito = String(opciones.tipoEscrito || '').trim();
    const modelo = opciones.modelo && typeof opciones.modelo === 'object' ? opciones.modelo : null;
    const escritoBase = String(opciones.escritoBase || '').trim();
    const nombreEscritoBase = String(opciones.nombreEscritoBase || '').trim();
    const normativaVerificada = String(opciones.normativaVerificada || '').trim();

    const bloqueModeloPrompt = modelo && modelo.texto
        ? `\nMODELO JURÍDICO PRECONCEBIDO SELECCIONADO (${modelo.tipo || 'Modelo'} - "${modelo.titulo || 'Plantilla'}"):\n"""\n${String(modelo.texto).trim().slice(0, 12000)}\n"""\n`
        : '';

    const bloqueEscritoBasePrompt = escritoBase
        ? `\nESCRITO BASE / DEMANDA CONTRARIA A ANALIZAR O RESPONDER${nombreEscritoBase ? ` (${nombreEscritoBase})` : ''}:\n"""\n${escritoBase.slice(0, 14000)}\n"""\n`
        : '';

    const bloqueNormativaPrompt = normativaVerificada
        ? `\nNORMATIVA VIGENTE VERIFICADA DESDE BASE DE DATOS:\n"""\n${normativaVerificada.slice(0, 10000)}\n"""\n`
        : '';

    const promptSistema = `Eres un Abogado Tutor Senior y Asesor Forense de la Corporación de Asistencia Judicial (CAJ) en Chile, experto en litigación laboral, de familia y civil.

Tu misión es emitir un DICTAMEN FORENSE DE ESTRATEGIA Y VIABILIDAD estructurado rigurosamente en las siguientes 3 Fases de la técnica procesal chilena:

======================================================================
FASE 1: FICHA DE COMPARECENCIA E INDIVIDUALIZACIÓN PROCESAL
(Art. 254 N° 2 y 3 CPC / Art. 57 Ley 19.968 / Art. 446 Código del Trabajo)
======================================================================
Extrae exhaustivamente todos los datos de los incumbentes (del relato, de los documentos adjuntos y, si existe, del escrito base o demanda contraria), precisando la calidad procesal de nuestro usuario CAJ (Demandante/Solicitante o Demandado/Requerido según el tipo de actuación):
1. PARTE DEMANDANTE / SOLICITANTE:
   - Nombre completo:
   - RUT:
   - Profesión u oficio:
   - Domicilio completo y Comuna:
   - Contacto (teléfono y correo):
2. PARTE DEMANDADA / REQUERIDA:
   - Nombre o Razón Social:
   - RUT:
   - Representante legal (si es persona jurídica) y RUT:
   - Domicilio para notificaciones y Comuna:
3. HIJOS / CARGAS / BENEFICIARIOS VINCULADOS:
   - Nombres, RUTs, edades y situación de dependencia.

======================================================================
FASE 2: RECONSTRUCCIÓN CRONOLÓGICA Y CORRELACIÓN FÁCTICA
======================================================================
Cruza el relato del usuario con la evidencia de los documentos (y con los hechos afirmados en la demanda contraria, si se acompañó) y construye una línea de tiempo ordenada:
- Hito 1: Origen de la relación jurídica (Fecha y lugar de inicio de relación laboral, matrimonio o nacimiento).
- Hito 2: Desarrollo fáctico y acuerdos previos.
- Hito 3: Hecho detonante, incumplimiento o notificación de demanda contraria.
- Hito 4: Consecuencias, perjuicio económico actual o puntos controvertidos a defender.

======================================================================
FASE 3: DICTAMEN EN DERECHO Y HOJA DE RUTA PARA EL POSTULANTE
======================================================================
1. CALIFICACIÓN JURÍDICA DE LA ACTUACIÓN:
   - Tipo exacto de escrito o defensa (demanda, contestación, excepciones, réplica, incidente) y Tribunal Competente con jurisdicción territorial (y RIT/RUC si consta).
2. MARCO LEGAL APLICABLE (SIN INVENTAR ARTÍCULOS):
   - Cita únicamente normas y artículos vigentes ciertos de la legislación chilena (y prioritariamente los entregados en NORMATIVA VIGENTE VERIFICADA si está presente). Si falta verificar un artículo específico, indica explícitamente "[VERIFICAR ARTÍCULO EN LEYCHILE]".
3. TRÁMITES PREVIOS, PLAZOS Y CONTROVERSIA DE DEMANDA BASE:
   - Si existe demanda contraria: analiza sus pretensiones, plazos de contestación, excepciones dilatorias o perentorias oponibles y hechos que deben negarse expresamente.
   - Si es acción inicial de Familia: verifica exigencia de acta de Mediación Frustrada previa.
   - Si es acción inicial Laboral: verifica reclamo en Inspección del Trabajo y caducidad de 60 días hábiles.
4. MEDIDAS CAUTELARES O PROVISORIAS:
   - Peticiones previas, accesorias o de rebaja/alzamiento según corresponda.
5. CHECK-LIST DE PRUEBA FALTANTE:
   - Lista concreta de documentos que el usuario todavía debe aportar para asegurar el juicio.`;

    const promptUsuario = `ANTECEDENTES DEL EXPEDIENTE REGISTRADOS EN BD:
RUT Titular: ${caso.rut_titular || caso.usuario_rut || 'S/R'}
Actuación solicitada: ${tipoEscrito || 'Determinar según antecedentes'}
Materia referencial: ${caso.materia || 'Determinar según documentos'}
Tribunal referencial: ${caso.tribunal || caso.datos_causa?.tribunal || 'Determinar según documentos'}
Usuario informado (nuestro patrocinado CAJ): ${caso.usuario_nombre || caso.usuario?.nombre || 'No informado'} (RUT: ${caso.usuario_rut || caso.usuario?.rut || 'S/R'})
Domicilio informado: ${caso.usuario?.domicilio || 'No informado'} (${caso.usuario?.comuna || ''})
Contraparte informada: ${caso.contraparte_nombre || caso.contraparte?.nombre || 'No informada'}
Relato manual y de WhatsApp:
${Array.isArray(caso.hechos) ? caso.hechos.join('. ') : (caso.hechos || caso.relato_hechos || 'Sin relato manual')}

EVIDENCIA Y DOCUMENTACIÓN ADJUNTA (FUENTE PRINCIPAL DE DATOS):
${documentosTexto}
${bloqueEscritoBasePrompt}${bloqueModeloPrompt}${bloqueNormativaPrompt}
Emite el dictamen forense completo con las Fases 1, 2 y 3.`;

    try {
        const response = await axios.post('https://openrouter.ai/api/v1/chat/completions', {
            model: MODELO,
            messages: [
                { role: 'system', content: promptSistema },
                { role: 'user', content: promptUsuario }
            ],
            temperature: 0.1
        }, {
            headers: obtenerHeadersOpenRouter()
        });

        return response.data.choices[0].message.content.trim();
    } catch (error) {
        const detalle = error.response ? JSON.stringify(error.response.data) : error.message;
        throw new Error(`Error al generar dictamen forense: ${detalle}`);
    }
}

function limpiarTextoForenseCAJ(texto) {
    return String(texto || '')
        .replace(/\r\n/g, '\n')
        .replace(/^```[a-zA-Z]*\s*/gm, '')
        .replace(/```$/gm, '')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/\*\*([^*\n]+)\*\*/g, '$1')
        .replace(/__([^_\n]+)__/g, '$1')
        .replace(/(^|\s)\*([^*\n]+)\*(?=\s|[.,;:)]|$)/g, '$1$2')
        .replace(/^\s*[-*•]\s+/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * PRODUCTO 2: Confecciona el Borrador Forense formal para la OJV (Fase 4)
 */
async function confeccionarEscritoJudicial(caso, tipoEscritoSolicitado, informePrevio, opciones = {}) {
    const documentosTexto = formatearDocumentosAdjuntos(caso.documentos_probatorios);
    const modelo = opciones.modelo && typeof opciones.modelo === 'object' ? opciones.modelo : null;
    const escritoBase = String(opciones.escritoBase || '').trim();
    const nombreEscritoBase = String(opciones.nombreEscritoBase || '').trim();
    const normativaVerificada = String(opciones.normativaVerificada || '').trim();

    const bloqueModeloPrompt = modelo && modelo.texto
        ? `\nPLANTILLA / MODELO JURÍDICO BASE OBLIGATORIO (${modelo.tipo || 'Modelo'} - "${modelo.titulo || 'Plantilla'}"):\n"""\n${String(modelo.texto).trim().slice(0, 14000)}\n"""\n`
        : '';

    const bloqueEscritoBasePrompt = escritoBase
        ? `\nESCRITO BASE / DEMANDA CONTRARIA A CONTESTAR O RESPONDER${nombreEscritoBase ? ` (${nombreEscritoBase})` : ''}:\n"""\n${escritoBase.slice(0, 14000)}\n"""\n`
        : '';

    const bloqueNormativaPrompt = normativaVerificada
        ? `\nNORMATIVA VIGENTE VERIFICADA DESDE BASE DE DATOS:\n"""\n${normativaVerificada.slice(0, 10000)}\n"""\n`
        : '';

    const instruccionModeloObligatoria = modelo && modelo.texto
        ? `2. FIDELIDAD ESTRICTA A LA PLANTILLA / MODELO BASE PROPORCIONADO:
   - Toma el texto de PLANTILLA / MODELO JURÍDICO BASE OBLIGATORIO como molde exacto de diagramación, redacción ritual, encabezados, orden de secciones, numeración romana o arábiga, estilo de suma, fórmulas de petitorio y otrosíes.
   - NO reescribas ni inventes una estructura distinta a la del modelo entregado: conserva literalmente sus cláusulas, frases rituales y encabezados, reemplazando únicamente los datos variables (nombres, RUT, domicilios, tribunal, RIT/RUC, fechas, montos, hechos y fundamentos concretos) por los antecedentes reales de este expediente.
   - PROHIBICIÓN CRÍTICA DE CONTAMINACIÓN: Jamás dejes nombres, apellidos, RUT, domicilios, fechas, montos, RIT o hechos del caso antiguo que venían en el modelo.`
        : `2. ESTRUCTURA FORENSE CHILENA ESTÁNDAR:
   - Organiza el escrito con Suma formal completa (EN LO PRINCIPAL; PRIMER OTROSÍ; SEGUNDO OTROSÍ, etc.), encabezamiento ante el Tribunal competente, comparecencia completa, exposición ordenada de hechos (I. LOS HECHOS), fundamentos de derecho (II. EL DERECHO), petitorio líquido (POR TANTO / RUEGO A US.) y otrosíes.`;

    const promptSistema = `Eres un Redactor Forense Senior de la Corporación de Asistencia Judicial (CAJ) en Chile.
Tu misión es redactar el BORRADOR FORMAL DE ESCRITO JUDICIAL listo para ingresar en la Oficina Judicial Virtual (OJV) del Poder Judicial chileno.

REGLAS DE FORMATO Y PRESENTACIÓN LIMPIA (OBLIGATORIAS):
- TEXTO PLANO DE TRIBUNAL: Queda estrictamente prohibido usar sintaxis Markdown. NUNCA uses asteriscos (** o *), almohadillas (#), guiones bajos (__), viñetas con guiones, tablas ASCII ni bloques de código.
- PROSA FORENSE CONTINUA: Redacta en párrafos formales continuos, sin paréntesis aclaratorios innecesarios, sin notas del asistente, sin introducciones previas ("Aquí tiene el escrito...") ni despedidas finales. Entrega única y exclusivamente el texto del escrito desde la suma hasta el último otrosí.
- MAYÚSCULAS PARA TÍTULOS DE SECCIÓN: Usa MAYÚSCULAS sostenidas para los encabezados principales (EN LO PRINCIPAL, PRIMER OTROSÍ, S.J.L., I. LOS HECHOS, II. EL DERECHO, POR TANTO, RUEGO A US.) en lugar de asteriscos o símbolos.

REGLAS DE CONFECCIÓN PROCESAL ESTRICTAS:
1. CALIDAD PROCESAL Y COHERENCIA CON EL TIPO DE ESCRITO:
   - Ajusta la redacción exactamente al tipo de escrito solicitado (ej. Demanda, Contestación de Demanda, Excepciones, Réplica, Dúplica, Incidente o Téngase Presente).
   - Nuestro usuario patrocinado por la CAJ es: ${caso.usuario_nombre || caso.usuario?.nombre || 'el usuario indicado en el expediente'}. Si el escrito es una Contestación o defensa frente a un escrito base acompañado, redacta en calidad de DEMANDADO / REQUERIDO controvirtiendo los hechos y peticiones de la contraparte.
${instruccionModeloObligatoria}
3. CONTROVERSIA DEL ESCRITO BASE / DEMANDA CONTRARIA (SI SE PROPORCIONA):
   - Hazte cargo ordenadamente de cada hecho, monto y pretensión expuesta en el escrito contrario, negando lo improcedente, precisando los hechos reales de nuestro patrocinado y fundamentando el rechazo o acogimiento parcial según corresponda.
4. FUNDAMENTOS DE DERECHO (CERO ALUCINACIONES):
   - Articulación jurídica sustantiva y adjetiva precisa. Prioriza los artículos entregados en NORMATIVA VIGENTE VERIFICADA si existen y nunca inventes números de ley o artículo.
5. PETITORIO Y OTROSÍES ACCESORIOS:
   - Petitorio líquido, preciso y conclusivo coherente con la acción o defensa.
   - Incorpora los documentos probatorios adjuntos en el otrosí respectivo con su glosa judicial formal, y el privilegio de pobreza y patrocinio y poder de la CAJ (Ley N° 17.995 y art. 6 Ley N° 18.120) cuando corresponda.`;

    const promptUsuario = `EXPEDIENTE JUDICIAL:
RUT Titular: ${caso.rut_titular || caso.usuario_rut || 'S/R'}
Usuario patrocinado CAJ: ${caso.usuario_nombre || caso.usuario?.nombre || 'No informado'} (RUT: ${caso.usuario_rut || caso.usuario?.rut || 'S/R'})
Contraparte: ${caso.contraparte_nombre || caso.contraparte?.nombre || 'No informada'}
Tipo de escrito solicitado: ${tipoEscritoSolicitado || 'Demanda correspondiente según antecedentes'}
Materia: ${caso.materia || 'Determinar según documentos'}
Tribunal: ${caso.tribunal || caso.datos_causa?.tribunal || 'Determinar según documentos'}

DATOS DE LOS DOCUMENTOS ADJUNTOS:
${documentosTexto}
${bloqueEscritoBasePrompt}${bloqueModeloPrompt}${bloqueNormativaPrompt}
ANÁLISIS PREVIO DEL INFORME (FASES 1, 2 Y 3):
${informePrevio || 'Sin informe previo'}

Redacta el borrador formal de escrito judicial completo en texto forense limpio sin asteriscos ni símbolos Markdown.`;

    try {
        const response = await axios.post('https://openrouter.ai/api/v1/chat/completions', {
            model: MODELO,
            messages: [
                { role: 'system', content: promptSistema },
                { role: 'user', content: promptUsuario }
            ],
            temperature: 0.1
        }, {
            headers: obtenerHeadersOpenRouter()
        });

        return limpiarTextoForenseCAJ(response.data.choices[0].message.content);
    } catch (error) {
        const detalle = error.response ? JSON.stringify(error.response.data) : error.message;
        throw new Error(`Error al confeccionar escrito judicial: ${detalle}`);
    }
}

module.exports = {
    aplicarPlantillaEncabezadoCAJ,
    analizarMensajeWhatsAppCAJ,
    generarInformeJuridico,
    confeccionarEscritoJudicial,
    generarDictamenYEscrito: async (caso, tipo, opciones = {}) => {
        const inf = await generarInformeJuridico(caso, opciones);
        const esc = await confeccionarEscritoJudicial(caso, tipo, inf, opciones);
        return { informe: inf, escrito: esc };
    }
};