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
function normalizarObjetoDocumentoCAJ(doc) {
    let d = doc;
    if (typeof doc === 'string' && doc.startsWith('{')) {
        try { d = JSON.parse(doc); } catch (_) {}
    }
    return d && typeof d === 'object' ? d : {};
}

function resolverRolYCuraduriaDocumentoCAJ(d) {
    const nombre = String(d.nombre_archivo || d.nombreArchivo || d.nombre || 'Archivo adjunto').trim();
    const glosa = String(d.glosa_para_otrosi || d.glosaOtrosi || '').trim();
    const rolExplicito = String(d.rol_documental || '').trim();

    let rol = rolExplicito;
    if (!['expediente_ebook', 'prueba_documental', 'borrador_interno'].includes(rol)) {
        if (d.es_ebook || /ebook|carpeta[_\s-]?judicial|expediente[_\s-]?completo/i.test(nombre)) {
            rol = 'expediente_ebook';
        } else if (/\b(minuta|borrador|plantilla|modelo|escrito_?caj|contestacion_?borrador)\b/i.test(nombre)) {
            rol = 'borrador_interno';
        } else {
            rol = 'prueba_documental';
        }
    }

    const esWhatsappSinCurar =
        rol === 'prueba_documental' &&
        typeof d.incluir_en_prueba !== 'boolean' &&
        /^whatsapp_/i.test(nombre) &&
        (!glosa || glosa === 'S/G') &&
        String(d.estado_analisis || '').toLowerCase() !== 'analizado';

    const incluirEnPrueba = rol === 'prueba_documental'
        ? (typeof d.incluir_en_prueba === 'boolean' ? d.incluir_en_prueba : !esWhatsappSinCurar)
        : false;

    return {
        nombre,
        rol,
        incluirEnPrueba,
        esWhatsappSinCurar
    };
}

function formatearDocumentosAdjuntos(documentos) {
    if (!Array.isArray(documentos) || documentos.length === 0) {
        return 'No se han acompañado documentos aún.';
    }

    const ebooks = [];
    const pruebas = [];
    const excluidos = [];

    documentos.forEach((raw, idx) => {
        const d = normalizarObjetoDocumentoCAJ(raw);
        const meta = resolverRolYCuraduriaDocumentoCAJ(d);
        const tipo = String(d.tipo_documento || d.tipo || 'Documento Adjunto').trim();
        const resumen = String(d.resumen_probatorio || d.resumen || '').trim() || 'Sin resumen registrado';
        const glosa = String(d.glosa_para_otrosi || d.glosaOtrosi || '').trim();
        const notaAsesor = String(d.nota_asesor || '').trim();
        const textoMemoria = String(d.texto_en_memoria || d.texto_extraido || d.textoExtraido || '').trim();

        if (meta.rol === 'expediente_ebook') {
            const dc = d.datos_causa_detectados && typeof d.datos_causa_detectados === 'object'
                ? d.datos_causa_detectados
                : {};
            const cabeceraEbook = [
                dc.tribunal ? `Tribunal: ${dc.tribunal}` : '',
                dc.rit ? `RIT/ROL: ${dc.rit}` : '',
                dc.ruc ? `RUC: ${dc.ruc}` : '',
                dc.caratula ? `Carátula: ${dc.caratula}` : '',
                dc.etapa ? `Etapa: ${dc.etapa}` : '',
                dc.ultima_resolucion ? `Última resolución detectada: ${dc.ultima_resolucion}` : ''
            ].filter(Boolean).join(' | ');

            ebooks.push(`=======================================================
[EXPEDIENTE JUDICIAL / EBOOK #${ebooks.length + 1}]: ${meta.nombre}
- DATOS DE CAUSA DETECTADOS: ${cabeceraEbook || 'Revisar contenido íntegro'}
- RESUMEN PROCESAL: ${resumen}
${notaAsesor ? `- NOTA DEL ASESOR: ${notaAsesor}\n` : ''}${textoMemoria ? `- CONTENIDO DEL EXPEDIENTE (LECTURA EN MEMORIA):\n${textoMemoria.slice(0, 38000)}` : '- CONTENIDO: Sin texto digital extraído.'}
=======================================================`);
        } else if (meta.incluirEnPrueba) {
            pruebas.push(`=======================================================
[PRUEBA DOCUMENTAL CURADA #${pruebas.length + 1}]: ${tipo} (${meta.nombre})
- RESUMEN PROBATORIO: ${resumen}
- GLOSA JUDICIAL PARA OTROSÍ: "${glosa || `Documento denominado ${meta.nombre}.`}"
${notaAsesor ? `- NOTA DEL ASESOR: ${notaAsesor}\n` : ''}${textoMemoria ? `- CONTENIDO RELEVANTE DEL DOCUMENTO:\n${textoMemoria.slice(0, 6000)}` : ''}
=======================================================`);
        } else {
            const motivo = meta.rol === 'borrador_interno'
                ? 'Borrador / Minuta interna'
                : (meta.esWhatsappSinCurar ? 'Archivo WhatsApp sin curar ni clasificar' : 'Excluido de prueba por el asesor');
            excluidos.push(`- [EXCLUIDO #${idx + 1}] ${meta.nombre} (${motivo}) — PROHIBIDO ofrecer en otrosí o tabla de prueba.`);
        }
    });

    const bloques = [];

    if (ebooks.length > 0) {
        bloques.push(`SECCION A — EXPEDIENTE JUDICIAL / EBOOK DEL TRIBUNAL (FUENTE PRINCIPAL DE HECHOS, FOLIOS Y RESOLUCIONES VIGENTES; NO OFRECER INTEGRO COMO PRUEBA):\n${ebooks.join('\n\n')}`);
    }

    if (pruebas.length > 0) {
        bloques.push(`SECCION B — PRUEBA DOCUMENTAL CURADA (UNICOS DOCUMENTOS AUTORIZADOS PARA OFRECER EN OTROSI O TABLA DE PRUEBA):\n${pruebas.join('\n\n')}`);
    } else {
        bloques.push('SECCION B — PRUEBA DOCUMENTAL CURADA:\nNo hay documentos marcados actualmente para ofrecer en el otrosí de prueba. No agregues ni inventes archivos excluidos.');
    }

    if (excluidos.length > 0) {
        bloques.push(`SECCION C — DOCUMENTOS INTERNOS O EXCLUIDOS (NO OFRECER COMO PRUEBA):\n${excluidos.join('\n')}`);
    }

    return bloques.join('\n\n');
}

function extraerDatosEbookDesdeDocumentosCAJ(documentos) {
    if (!Array.isArray(documentos)) {
        return {};
    }
    for (const raw of documentos) {
        const d = normalizarObjetoDocumentoCAJ(raw);
        const meta = resolverRolYCuraduriaDocumentoCAJ(d);
        if (meta.rol === 'expediente_ebook' && d.datos_causa_detectados && typeof d.datos_causa_detectados === 'object') {
            return d.datos_causa_detectados;
        }
    }
    return {};
}

function extraerDatosExpedienteUnificadosCAJ(caso, opciones = {}) {
    const fp = caso.ficha_personal && typeof caso.ficha_personal === 'object' ? caso.ficha_personal : {};
    const fj = caso.ficha_juridica && typeof caso.ficha_juridica === 'object' ? caso.ficha_juridica : {};
    const ebook = extraerDatosEbookDesdeDocumentosCAJ(caso.documentos_probatorios);
    const perfil = (opciones.perfilAbogado && typeof opciones.perfilAbogado === 'object')
        ? opciones.perfilAbogado
        : ((caso.abogado_patrocinante && typeof caso.abogado_patrocinante === 'object') ? caso.abogado_patrocinante : {});

    const nombreDesdeFicha = [fp.nombres, fp.apellido1, fp.apellido2]
        .map((x) => String(x || '').trim())
        .filter(Boolean)
        .join(' ');

    const nombreUsuario = nombreDesdeFicha || caso.usuario_nombre || caso.nombre || caso.usuario?.nombre || 'No informado';
    const rutUsuario = caso.usuario_rut || (caso.rut_titular && caso.rut_titular !== 'SIN-RUT' ? caso.rut_titular : '') || caso.usuario?.rut || 'No informado';
    const domicilioUsuario = caso.domicilio || caso.usuario_domicilio || caso.usuario?.domicilio || 'No informado';
    const comunaUsuario = fp.comuna || caso.usuario_comuna || caso.usuario?.comuna || '';
    const profesionUsuario = fp.profesion || caso.usuario_profesion || caso.usuario?.profesion || 'No informada';
    const estadoCivilUsuario = fp.estadoCivil || 'No informado';
    const nacionalidadUsuario = fp.nacionalidad || 'Chilena';
    const correoUsuario = fp.email || caso.usuario_correo || caso.usuario?.correo || 'No informado';
    const telefonoUsuario = caso.telefono_contacto || caso.telefono_verificado || caso.telefono || fp.telefonoFijo || caso.usuario?.telefono || 'No informado';

    const nombreContraparte = caso.contraparte_nombre || (typeof caso.contraparte === 'string' ? caso.contraparte : caso.contraparte?.nombre) || 'No informada en ficha inicial';
    const rutContraparte = caso.contraparte_rut || caso.contraparte?.rut || 'No informado en ficha inicial';
    const domicilioContraparte = caso.contraparte_domicilio || caso.contraparte?.domicilio || 'No informado en ficha inicial';

    const tribunal = caso.tribunal || caso.datos_causa?.tribunal || ebook.tribunal || 'Determinar según antecedentes';
    const rit = fj.numeroCausa || caso.rit || caso.datos_causa?.rit || ebook.rit || 'No informado en ficha inicial';
    const ruc = fj.ruc || caso.ruc || caso.datos_causa?.ruc || ebook.ruc || 'No informado en ficha inicial';
    const rol = caso.rol || caso.datos_causa?.rol || '';
    const caratula = fj.caratula || caso.caratula || caso.datos_causa?.caratula || ebook.caratula || 'No informada en ficha inicial';
    const calidadProcesal = fj.calidad || 'Determinar según antecedentes y tipo de escrito';
    const fechaAudiencia = fj.audiencia || '';
    const estadoProcesal = fj.estado || ebook.etapa || 'En tramitación';
    const ultimaResolucionEbook = ebook.ultima_resolucion || '';
    const consultaJuridica = fj.consulta || '';
    const observacionesEntrevista = fj.observaciones || '';

    return {
        nombreUsuario,
        rutUsuario,
        domicilioUsuario,
        comunaUsuario,
        profesionUsuario,
        estadoCivilUsuario,
        nacionalidadUsuario,
        correoUsuario,
        telefonoUsuario,
        nombreContraparte,
        rutContraparte,
        domicilioContraparte,
        tribunal,
        rit,
        ruc,
        rol,
        caratula,
        calidadProcesal,
        fechaAudiencia,
        estadoProcesal,
        ultimaResolucionEbook,
        consultaJuridica,
        observacionesEntrevista,
        abogado: {
            nombre: String(perfil.nombre || '').trim(),
            rut: String(perfil.rut || '').trim(),
            domicilio: String(perfil.domicilio || '').trim(),
            correo: String(perfil.correo || '').trim(),
            telefono: String(perfil.telefono || '').trim(),
            centro: String(perfil.centro || 'Corporación de Asistencia Judicial (CAJ)').trim(),
            postulanteNombre: String(perfil.postulanteNombre || '').trim(),
            postulanteRut: String(perfil.postulanteRut || '').trim()
        }
    };
}

async function generarInformeJuridico(caso, opciones = {}) {
    const documentosTexto = formatearDocumentosAdjuntos(caso.documentos_probatorios);
    const tipoEscrito = String(opciones.tipoEscrito || '').trim();
    const modelo = opciones.modelo && typeof opciones.modelo === 'object' ? opciones.modelo : null;
    const escritoBase = String(opciones.escritoBase || '').trim();
    const nombreEscritoBase = String(opciones.nombreEscritoBase || '').trim();
    const normativaVerificada = String(opciones.normativaVerificada || '').trim();
    const contextoExpediente = construirContextoExpedienteCompletoCAJ(caso, tipoEscrito, documentosTexto, opciones);

    const bloqueModeloPrompt = modelo && modelo.texto
        ? `\nMODELO JURÍDICO PRECONCEBIDO SELECCIONADO (${modelo.tipo || 'Modelo'} - "${modelo.titulo || 'Plantilla'}"):\n"""\n${String(modelo.texto).trim().slice(0, 10000)}\n"""\n`
        : '';

    const bloqueEscritoBasePrompt = escritoBase
        ? `\nESCRITO BASE / DEMANDA CONTRARIA A ANALIZAR O RESPONDER${nombreEscritoBase ? ` (${nombreEscritoBase})` : ''}:\n"""\n${escritoBase.slice(0, 14000)}\n"""\n`
        : '';

    const bloqueNormativaPrompt = normativaVerificada
        ? `\nNORMATIVA VIGENTE VERIFICADA DESDE BASE DE DATOS:\n"""\n${normativaVerificada.slice(0, 10000)}\n"""\n`
        : '';

    const promptSistema = `Eres un Abogado Tutor Senior y Asesor Forense de la Corporación de Asistencia Judicial (CAJ) en Chile, experto en litigación laboral, de familia y civil.

Tu misión es emitir un DICTAMEN FORENSE DE ESTRATEGIA Y VIABILIDAD estructurado rigurosamente en las siguientes 3 Fases de la técnica procesal chilena:

REGLAS CRÍTICAS DE PRECISIÓN:
- Si existe un Ebook o expediente judicial en SECCION A, léelo como fuente principal del estado real de la causa (RIT, RUC, domicilios acreditados, medidas cautelares y última resolución vigente, verificando si una demanda fue acogida a tramitación o declarada no ha lugar).
- Jamás confundas competencias ni atribuyas delitos penales (injurias, calumnias, amenazas, desacato) al Código Civil.
- En prueba disponible, considera únicamente los documentos de SECCION B (Prueba Documental Curada) y los folios concretos del Ebook; nunca ofrezcas archivos excluidos ni borradores internos.

======================================================================
FASE 1: FICHA DE COMPARECENCIA E INDIVIDUALIZACIÓN PROCESAL
(Art. 254 N° 2 y 3 CPC / Art. 57 Ley 19.968 / Art. 446 Código del Trabajo)
======================================================================
Extrae exhaustivamente todos los datos reales verificables (Tribunal, RIT, RUC, Carátula, calidad procesal de nuestro patrocinado CAJ, domicilios exactos y partes):
1. PARTE DEMANDANTE / DENUNCIANTE / SOLICITANTE:
2. PARTE DEMANDADA / DENUNCIADA / REQUERIDA:
3. HIJOS / CARGAS / BENEFICIARIOS VINCULADOS (si existen):

======================================================================
FASE 2: RECONSTRUCCIÓN CRONOLÓGICA Y ESTADO PROCESAL REAL
======================================================================
Cruza el relato con los folios del Ebook y la prueba curada en línea de tiempo ordenada, destacando hitos procesales, resoluciones vigentes, medidas cautelares y eventuales riesgos (como remisión al Ministerio Público o apercibimientos).

======================================================================
FASE 3: DICTAMEN EN DERECHO Y HOJA DE RUTA PARA EL POSTULANTE
======================================================================
1. CALIFICACIÓN JURÍDICA Y PROCEDENCIA ACTUAL DE LA ACTUACIÓN SOLICITADA.
2. MARCO LEGAL APLICABLE (SOLO NORMAS CHILENAS VIGENTES REALES; SI FALTA VERIFICAR UN ARTÍCULO, INDICA "[VERIFICAR ARTÍCULO EN LEYCHILE]").
3. ANÁLISIS DE PRETENSIONES CONTRARIAS, DEFENSAS Y EXCEPCIONES.
4. MEDIDAS CAUTELARES O PROVISORIAS.
5. CHECK-LIST DE PRUEBA CURADA Y PRUEBA FALTANTE.`;

    const promptUsuario = `${contextoExpediente}
${bloqueEscritoBasePrompt}${bloqueModeloPrompt}${bloqueNormativaPrompt}
Emite el dictamen forense completo con las Fases 1, 2 y 3 en texto limpio sin asteriscos ni Markdown.`;

    try {
        const response = await axios.post('https://openrouter.ai/api/v1/chat/completions', {
            model: obtenerModeloRedaccionCAJ(),
            messages: [
                { role: 'system', content: promptSistema },
                { role: 'user', content: promptUsuario }
            ],
            temperature: 0.1,
            max_tokens: Number(process.env.MAX_TOKENS_INFORME) || 3200
        }, {
            headers: obtenerHeadersOpenRouter()
        });

        return limpiarTextoForenseCAJ(response.data.choices[0].message.content);
    } catch (error) {
        const detalle = error.response ? JSON.stringify(error.response.data) : error.message;
        throw new Error(`Error al generar dictamen forense: ${detalle}`);
    }
}

function limpiarTextoForenseCAJ(texto) {
    return String(texto || '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/^```[a-zA-Z]*\s*$/gm, '')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/\*\*([^*\n]+)\*\*/g, '$1')
        .replace(/__([^_\n]+)__/g, '$1') .replace(/(^\vert{}\s)\*([^*\n]+)\*(?=\s\vert{}[.,;:)]\vert{}$)/g, '$1$2')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function obtenerModeloRedaccionCAJ() {
    return String(process.env.MODELO_REDACCION_LEGAL || MODELO).trim();
}

function extraerJsonDesdeRespuestaIA(contenido) {
    const limpio = String(contenido || '')
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();

    try {
        return JSON.parse(limpio);
    } catch (_) {
        const inicio = limpio.indexOf('{');
        const fin = limpio.lastIndexOf('}');
        if (inicio !== -1 && fin > inicio) {
            return JSON.parse(limpio.slice(inicio, fin + 1));
        }
        throw new Error('La IA no devolvió un JSON válido.');
    }
}

async function llamarOpenRouterJsonCAJ(messages, maxTokens = 2400, temperature = 0.05) {
    const modeloActivo = obtenerModeloRedaccionCAJ();
    const payloadBase = {
        model: modeloActivo,
        messages,
        temperature,
        max_tokens: maxTokens
    };

    try {
        const response = await axios.post(
            'https://openrouter.ai/api/v1/chat/completions',
            {
                ...payloadBase,
                response_format: { type: 'json_object' }
            },
            { headers: obtenerHeadersOpenRouter() }
        );
        return extraerJsonDesdeRespuestaIA(response.data.choices[0].message.content);
    } catch (error) {
        const status = error?.response?.status;
        if (status === 400 || status === 422) {
            const retry = await axios.post(
                'https://openrouter.ai/api/v1/chat/completions',
                payloadBase,
                { headers: obtenerHeadersOpenRouter() }
            );
            return extraerJsonDesdeRespuestaIA(retry.data.choices[0].message.content);
        }
        throw error;
    }
}

function construirContextoExpedienteCompletoCAJ(caso, tipoEscritoSolicitado, documentosTexto, opciones = {}) {
    const u = extraerDatosExpedienteUnificadosCAJ(caso, opciones);
    const relatoHechos = Array.isArray(caso.hechos)
        ? caso.hechos.join('\n')
        : String(caso.hechos || caso.relato_hechos || 'Sin relato manual registrado');
    const instruccionesAsesor = String(opciones.instruccionesAsesor || '').trim();

    const bloqueAbogado = u.abogado.nombre
        ? `ABOGADO PATROCINANTE / CENTRO CAJ (USAR LITERALMENTE EN COMPARECENCIA, PATROCINIO Y FIRMA):
- Abogado Patrocinante: ${u.abogado.nombre}
- RUT Abogado: ${u.abogado.rut || 'No informado'}
- Centro / Domicilio: ${u.abogado.centro}${u.abogado.domicilio ? ` — ${u.abogado.domicilio}` : ''}
- Correo notificaciones: ${u.abogado.correo || 'No informado'}
- Teléfono: ${u.abogado.telefono || 'No informado'}${u.abogado.postulanteNombre ? `\n- Postulante / Apoderado delegado: ${u.abogado.postulanteNombre}${u.abogado.postulanteRut ? ` (RUT ${u.abogado.postulanteRut})` : ''}` : ''}`
        : `ABOGADO PATROCINANTE / CENTRO CAJ:
- Centro: ${u.abogado.centro}
- Datos individuales del abogado patrocinante aún no configurados en el panel.`;

    return `TIPO DE ESCRITO SOLICITADO POR EL ASESOR (MANDA SOBRE CUALQUIER ADJUNTO): ${tipoEscritoSolicitado || 'Determinar según antecedentes'}
MATERIA: ${caso.materia || 'Determinar según antecedentes'}
TRIBUNAL: ${u.tribunal}
RIT: ${u.rit} | RUC: ${u.ruc}${u.rol ? ` | ROL: ${u.rol}` : ''}
CARÁTULA: ${u.caratula}
CALIDAD PROCESAL DEL PATROCINADO: ${u.calidadProcesal}
ESTADO PROCESAL: ${u.estadoProcesal}${u.fechaAudiencia ? ` | PRÓXIMA AUDIENCIA: ${u.fechaAudiencia}` : ''}${u.ultimaResolucionEbook ? `\nÚLTIMA RESOLUCIÓN DETECTADA EN EBOOK: ${u.ultimaResolucionEbook}` : ''}

${bloqueAbogado}

PATROCINADO CAJ (NUESTRO REPRESENTADO):
- Nombre: ${u.nombreUsuario}
- RUT: ${u.rutUsuario}
- Nacionalidad / Estado civil / Profesión: ${u.nacionalidadUsuario} | ${u.estadoCivilUsuario} | ${u.profesionUsuario}
- Domicilio: ${u.domicilioUsuario}${u.comunaUsuario ? `, ${u.comunaUsuario}` : ''}
- Teléfono: ${u.telefonoUsuario} | Correo: ${u.correoUsuario}

CONTRAPARTE (VERIFICAR Y COMPLETAR CON EBOOK Y DOCUMENTOS ADJUNTOS):
- Nombre: ${u.nombreContraparte}
- RUT: ${u.rutContraparte}
- Domicilio: ${u.domicilioContraparte}

RELATO DE HECHOS DEL USUARIO / ENTREVISTA:
${relatoHechos}${u.consultaJuridica ? `\n\nCONSULTA JURÍDICA REGISTRADA:\n${u.consultaJuridica}` : ''}${u.observacionesEntrevista ? `\n\nOBSERVACIONES DE ENTREVISTA:\n${u.observacionesEntrevista}` : ''}${instruccionesAsesor ? `\n\nINSTRUCCIONES ESPECÍFICAS DEL ASESOR PARA ESTE ESCRITO:\n${instruccionesAsesor}` : ''}

ANTECEDENTES DOCUMENTALES SEPARADOS POR ROL:
${documentosTexto}`;
}

function sanitizarNombreArchivoDocxCAJ(titulo) {
    const limpio = String(titulo || 'Escrito_CAJ')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9_\- ]/g, ' ')
        .replace(/\s+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 75);
    return `${limpio || 'Escrito_CAJ'}.docx`;
}

async function extraerMapaProcesalVerificadoCAJ({
    contextoExpediente,
    tipoEscritoSolicitado,
    escritoBase,
    nombreEscritoBase,
    informePrevio,
    normativaVerificada
}) {
    const promptSistema = `Eres un Analista Procesal Senior de la Corporación de Asistencia Judicial (CAJ) de Chile.
Tu única tarea es auditar todos los antecedentes del expediente y devolver un objeto JSON estricto con la ficha procesal verificada para redactar un escrito coherente y sin contradicciones.

REGLAS CRÍTICAS DE INTEGRIDAD:
1. NATURALEZA DEL ESCRITO Y ESTADO PROCESAL REAL: Respeta estrictamente el tipo de escrito solicitado y verifica en SECCION A (Ebook / Expediente) cuál es la última resolución vigente (ej. si una presentación contraria fue declarada "no ha lugar", si hay audiencia fijada o medidas cautelares vigentes).
2. CERO CAMPOS VACÍOS SI EL DATO EXISTE: Extrae RIT, RUC, Tribunal, Carátula, domicilios exactos (revisando la comuna real en el Ebook), RUTs, fechas y folios reales antes de declarar un dato faltante.
3. CERO ALUCINACIONES: Si un dato efectivamente no figura en ninguna fuente, colócalo como "[POR COMPLETAR: descripción breve]" y regístralo en "alertas_faltantes".
4. PRUEBA ESTRICTAMENTE CURADA: En "prueba_documental" incluye ÚNICAMENTE los documentos listados en SECCION B (Prueba Documental Curada) o folios específicos del Ebook pertinentes a la defensa. Queda PROHIBIDO incluir archivos de SECCION C (borradores internos, minutas previas o capturas WhatsApp sin curar).
5. ABOGADO PATROCINANTE CAJ: Copia literalmente los datos entregados en ABOGADO PATROCINANTE / CENTRO CAJ si están informados.

Devuelve ÚNICAMENTE un JSON válido con esta estructura exacta:
{
  "naturaleza_escrito": "",
  "calidad_procesal_patrocinado": "",
  "estado_procesal_actual": "",
  "ultima_resolucion_vigente": "",
  "tribunal": "",
  "rit": "",
  "ruc": "",
  "rol": "",
  "materia": "",
  "caratula": "",
  "abogado_patrocinante": {
    "nombre": "",
    "rut": "",
    "domicilio": "",
    "correo": "",
    "telefono": "",
    "centro": "",
    "postulante_nombre": "",
    "postulante_rut": ""
  },
  "patrocinado": {
    "nombre": "",
    "rut": "",
    "profesion": "",
    "domicilio": "",
    "comuna": "",
    "correo": "",
    "telefono": ""
  },
  "contraparte": {
    "nombre": "",
    "rut": "",
    "domicilio": "",
    "comuna": "",
    "representante": ""
  },
  "beneficiarios_o_nna": [],
  "hechos_cronologicos": [],
  "pretensiones_contrarias_a_controvertir": [],
  "estrategia_y_peticiones_concretas": [],
  "prueba_documental": [
    {
      "numero": 1,
      "fecha": "",
      "folio": "",
      "descripcion": "",
      "glosa_judicial": ""
    }
  ],
  "normas_aplicables": [],
  "alertas_faltantes": []
}`;

    const bloqueEscritoBase = escritoBase
        ? `\nESCRITO BASE / DEMANDA CONTRARIA${nombreEscritoBase ? ` (${nombreEscritoBase})` : ''}:\n"""\n${escritoBase.slice(0, 12000)}\n"""\n`
        : '';

    const bloqueNormativa = normativaVerificada
        ? `\nNORMATIVA VIGENTE VERIFICADA:\n"""\n${normativaVerificada.slice(0, 8000)}\n"""\n`
        : '';

    const promptUsuario = `${contextoExpediente}
${bloqueEscritoBase}${bloqueNormativa}
DICTAMEN PREVIO (FASES 1, 2 Y 3):
${String(informePrevio || 'Sin informe previo').slice(0, 12000)}

Construye el JSON de Mapa Procesal Verificado para el escrito: "${tipoEscritoSolicitado || 'Escrito judicial según antecedentes'}".`;

    return await llamarOpenRouterJsonCAJ(
        [
            { role: 'system', content: promptSistema },
            { role: 'user', content: promptUsuario }
        ],
        2800,
        0.05
    );
}

async function ejecutarModoPlantillaDocxCAJ({
    caso,
    tipoEscritoSolicitado,
    modelo,
    contextoExpediente,
    escritoBase,
    nombreEscritoBase,
    informePrevio,
    normativaVerificada,
    fichaVerificada
}) {
    const { ensamblarDocxDesdePlantilla } = require('./motor_plantillas_docx_caj');
    const inspeccion = modelo.inspeccionDocx;

    const esquemaValores = {};
    for (const campo of (inspeccion.camposSimples || [])) {
        esquemaValores[campo] = '';
    }
    for (const cond of (inspeccion.condicionales || [])) {
        esquemaValores[cond] = false;
    }
    for (const bucle of (inspeccion.bucles || [])) {
        const ejemploFila = {};
        for (const subcampo of bucle.campos) {
            ejemploFila[subcampo] = '';
        }
        esquemaValores[bucle.nombre] = [ejemploFila];
    }

    const promptSistema = `Eres un Redactor Forense Senior de la Corporación de Asistencia Judicial (CAJ) de Chile especializado en ensamblado automático de plantillas judiciales DOCX.

Tu tarea es completar EXCLUSIVAMENTE los valores del JSON que exige la plantilla Word seleccionada, con redacción jurídica forense íntegra, coherente y lista para tribunal.

REGLAS OBLIGATORIAS:
1. Devuelve ÚNICAMENTE un objeto JSON válido con dos claves en el nivel raíz:
   - "valores": objeto que contiene EXACTAMENTE las claves del esquema de la plantilla.
   - "alertas_faltantes": arreglo de strings con datos reales que faltaron en el expediente.
2. REDACCIÓN INTEGRAL EN CAMPOS EXTENSOS: Cuando un marcador corresponda a secciones narrativas o jurídicas (ej. HECHOS, RELATO, DERECHO, FUNDAMENTOS, PETITORIO, CONTROVERSIA, OTROSIES), redacta texto forense chileno completo, articulado en párrafos bien fundados y coherentes, sin abreviar ni resumir en telegramas.
3. COHERENCIA CONTEXTUAL CON LA PLANTILLA: Lee el texto de referencia de la plantilla para respetar el formato exacto que espera cada marcador (si la frase ya incluye "don/doña", si va en mayúsculas, si espera solo el monto o una cláusula).
4. BUCLES DE TABLAS: Si el esquema tiene arreglos (bucles), entrega un objeto completo por cada fila real del expediente (ej. documentos, folios, gastos, hijos) con sus subcampos separados y limpios.
5. CERO CONTAMINACIÓN Y CERO INVENCIÓN: Usa solo antecedentes reales de este expediente y de la ficha procesal verificada. Si un dato puntual no existe en ninguna fuente, coloca "[POR COMPLETAR: dato]" en el campo y repórtalo en "alertas_faltantes".
6. SIN MARKDOWN: No incluyas asteriscos (**), almohadillas (#) ni bloques de código dentro de los valores de texto.`;

    const bloqueEscritoBase = escritoBase
        ? `\nESCRITO BASE / DEMANDA CONTRARIA${nombreEscritoBase ? ` (${nombreEscritoBase})` : ''}:\n"""\n${escritoBase.slice(0, 12000)}\n"""\n`
        : '';

    const bloqueNormativa = normativaVerificada
        ? `\nNORMATIVA VIGENTE VERIFICADA:\n"""\n${normativaVerificada.slice(0, 8000)}\n"""\n`
        : '';

    const promptUsuario = `ESQUEMA EXACTO DE MARCADORES QUE EXIGE LA PLANTILLA "${modelo.titulo || 'Plantilla DOCX'}":
${JSON.stringify({ valores: esquemaValores, alertas_faltantes: [] }, null, 2)}

TEXTO DE REFERENCIA DE LA PLANTILLA WORD (SOLO PARA ENTENDER DÓNDE VA CADA MARCADOR):
"""
${String(modelo.texto || '').slice(0, 12000)}
"""

MAPA PROCESAL VERIFICADO DEL EXPEDIENTE:
${JSON.stringify(fichaVerificada || {}, null, 2)}

ANTECEDENTES DEL EXPEDIENTE:
${contextoExpediente}
${bloqueEscritoBase}${bloqueNormativa}
DICTAMEN PREVIO:
${String(informePrevio || 'Sin informe previo').slice(0, 10000)}

Completa íntegramente el JSON de valores para ensamblar el documento final del tipo "${tipoEscritoSolicitado || modelo.tipo || 'Escrito Judicial'}".`;

    const respuestaJson = await llamarOpenRouterJsonCAJ(
        [
            { role: 'system', content: promptSistema },
            { role: 'user', content: promptUsuario }
        ],
        Number(process.env.MAX_TOKENS_PLANTILLA_DOCX) || 5500,
        0.1
    );

    const valores = respuestaJson && typeof respuestaJson.valores === 'object' && respuestaJson.valores !== null
        ? respuestaJson.valores
        : respuestaJson;

    const alertasModelo = Array.isArray(respuestaJson?.alertas_faltantes)
        ? respuestaJson.alertas_faltantes.map((x) => String(x || '').trim()).filter(Boolean)
        : [];

    const alertasFicha = Array.isArray(fichaVerificada?.alertas_faltantes)
        ? fichaVerificada.alertas_faltantes.map((x) => String(x || '').trim()).filter(Boolean)
        : [];

    const alertasFaltantes = Array.from(new Set([...alertasFicha, ...alertasModelo]));

    const resultadoEnsamblado = await ensamblarDocxDesdePlantilla(
        modelo.buffer,
        valores,
        inspeccion
    );

    const nombreUsuario = caso.usuario_nombre || caso.usuario?.nombre || 'Usuario_CAJ';
    const tituloBase = `${tipoEscritoSolicitado || modelo.titulo || 'Escrito_CAJ'} - ${nombreUsuario}`;

    return {
        modo: 'plantilla_docx',
        escrito: resultadoEnsamblado.textoExtraido || 'Documento DOCX ensamblado correctamente.',
        docxBuffer: resultadoEnsamblado.buffer,
        nombreArchivoDocx: sanitizarNombreArchivoDocxCAJ(tituloBase),
        camposCompletados: resultadoEnsamblado.datosAplicados,
        fichaVerificada,
        alertasFaltantes
    };
}

async function ejecutarModoRedaccionInteligenteCAJ({
    caso,
    tipoEscritoSolicitado,
    modelo,
    contextoExpediente,
    escritoBase,
    nombreEscritoBase,
    informePrevio,
    normativaVerificada,
    fichaVerificada
}) {
    const bloqueModeloEstilo = modelo && modelo.texto
        ? `\nMODELO DE REFERENCIA DE ESTILO Y ESTRUCTURA (SIN MARCADORES — "${modelo.titulo || 'Modelo'}"):
Úsalo ÚNICAMENTE como referencia de estilo forense, orden de capítulos y fórmulas rituales.
PROHIBIDO arrastrar nombres, RUT, RIT, fechas, folios, hechos o montos del caso antiguo que aparecen en este modelo.
PROHIBIDO cambiar el tipo de escrito solicitado ("${tipoEscritoSolicitado || 'Escrito Judicial'}") aunque el modelo sea de otra actuación.
"""
${String(modelo.texto).trim().slice(0, 12000)}
"""\n`
        : '';

    const bloqueEscritoBase = escritoBase
        ? `\nESCRITO BASE / DEMANDA CONTRARIA A CONTESTAR O RESPONDER${nombreEscritoBase ? ` (${nombreEscritoBase})` : ''}:\n"""\n${escritoBase.slice(0, 12000)}\n"""\n`
        : '';

    const bloqueNormativa = normativaVerificada
        ? `\nNORMATIVA VIGENTE VERIFICADA DESDE BASE DE DATOS:\n"""\n${normativaVerificada.slice(0, 9000)}\n"""\n`
        : '';

    const promptSistema = `Eres un Abogado Litigante y Redactor Forense Senior de la Corporación de Asistencia Judicial (CAJ) de Chile.
Tu misión es redactar un ESCRITO JUDICIAL ÍNTEGRO, COHERENTE, AUTOCONTENIDO y listo para ingresar en la Oficina Judicial Virtual (OJV) del Poder Judicial chileno.

REGLAS ABSOLUTAS DE COHERENCIA Y RACIONALIZACIÓN JURÍDICA:
1. UNIDAD Y COHERENCIA CON EL ESTADO PROCESAL REAL:
   - Redacta UNA SOLA PIEZA PROCESAL coherente de principio a fin, correspondiente exactamente a: "${tipoEscritoSolicitado || 'Escrito judicial según antecedentes'}".
   - Respeta estrictamente la realidad procesal acreditada en el Ebook y en la última resolución vigente (por ejemplo, si una demanda contraria fue declarada "no ha lugar", si solo sigue vigente una denuncia policial o si se ordenó minuta de prueba).
   - JAMÁS mezcles dos escritos distintos ni combines formatos incompatibles.
2. FUENTE DE VERDAD ÚNICA (MAPA PROCESAL VERIFICADO Y ABOGADO CAJ):
   - Respeta estrictamente RIT, RUC, Tribunal, Carátula, domicilios exactos (incluyendo comuna real), RUTs y rol procesal del MAPA PROCESAL VERIFICADO.
   - Usa los datos del ABOGADO PATROCINANTE / CENTRO CAJ en la comparecencia, patrocinio y firma si fueron informados. Solo usa "[POR COMPLETAR: descripción]" cuando el dato realmente no exista en ninguna fuente.
3. RIGOR NORMATIVO CHILENO (CERO ALUCINACIONES):
   - Cita exclusivamente normativa chilena vigente y pertinente a la competencia del tribunal.
   - JAMÁS atribuyas delitos penales (como injurias, calumnias, amenazas o desacato) al Código Civil ni plantees acciones ajenas a la competencia del tribunal de la causa.
4. PRUEBA ESTRICTAMENTE CURADA (PROHIBIDO METER BASURA DOCUMENTAL):
   - En el otrosí de documentos o tabla de prueba, ofrece ÚNICAMENTE los documentos autorizados en SECCION B (Prueba Documental Curada) o folios precisos del Ebook relevantes para la defensa.
   - QUEDA ESTRICTAMENTE PROHIBIDO listar archivos de SECCION C, capturas crudas "WhatsApp_..." con glosa S/G, borradores internos, minutas previas o el Ebook completo como medio de prueba.
5. RAZONAMIENTO JURÍDICO COMPLETO Y PRESENTACIÓN LIMPIA:
   - Exposición de hechos cronológica, circunstanciada y fundada en los antecedentes reales; controversia ordenada de la denuncia o demanda contraria; fundamentos de derecho sólidos; petitorio líquido y congruente con la suma y otrosíes.
   - Entrega únicamente el texto del escrito desde la carátula/suma hasta el último otrosí, sin notas del asistente, sin asteriscos (** o *), sin almohadillas (#) ni bloques de código.
   - Usa MAYÚSCULAS sostenidas para encabezados principales (EN LO PRINCIPAL, PRIMER OTROSÍ, S.J.L., I. LOS HECHOS, II. EL DERECHO, POR TANTO, RUEGO A US.).
   - Si el escrito incluye una tabla de prueba o gastos, preséntala únicamente como tabla limpia con barras verticales (| Columna 1 | Columna 2 |).`;

    const promptUsuario = `MAPA PROCESAL VERIFICADO (FUENTE DE VERDAD DE IDENTIDADES, ROLES Y HECHOS):
${JSON.stringify(fichaVerificada || {}, null, 2)}

EXPEDIENTE COMPLETO:
${contextoExpediente}
${bloqueEscritoBase}${bloqueModeloEstilo}${bloqueNormativa}
DICTAMEN JURÍDICO PREVIO (FASES 1, 2 Y 3):
${String(informePrevio || 'Sin informe previo').slice(0, 12000)}

Redacta ahora el borrador formal completo, íntegro y coherente de "${tipoEscritoSolicitado || 'Escrito judicial según antecedentes'}".`;

    const response = await axios.post('https://openrouter.ai/api/v1/chat/completions', {
        model: obtenerModeloRedaccionCAJ(),
        messages: [
            { role: 'system', content: promptSistema },
            { role: 'user', content: promptUsuario }
        ],
        temperature: 0.15,
        max_tokens: Number(process.env.MAX_TOKENS_ESCRITO) || 6000
    }, {
        headers: obtenerHeadersOpenRouter()
    });

    const textoLimpio = limpiarTextoForenseCAJ(response.data.choices[0].message.content);
    const alertasFaltantes = Array.isArray(fichaVerificada?.alertas_faltantes)
        ? fichaVerificada.alertas_faltantes.map((x) => String(x || '').trim()).filter(Boolean)
        : [];

    return {
        modo: 'redaccion_inteligente',
        escrito: textoLimpio,
        docxBuffer: null,
        nombreArchivoDocx: null,
        camposCompletados: null,
        fichaVerificada,
        alertasFaltantes
    };
}

async function confeccionarEscritoDual(caso, tipoEscritoSolicitado, informePrevio, opciones = {}) {
    const documentosTexto = formatearDocumentosAdjuntos(caso.documentos_probatorios);
    const modelo = opciones.modelo && typeof opciones.modelo === 'object' ? opciones.modelo : null;
    const escritoBase = String(opciones.escritoBase || '').trim();
    const nombreEscritoBase = String(opciones.nombreEscritoBase || '').trim();
    const normativaVerificada = String(opciones.normativaVerificada || '').trim();
    const contextoExpediente = construirContextoExpedienteCompletoCAJ(
        caso,
        tipoEscritoSolicitado,
        documentosTexto,
        opciones
    );

    let fichaVerificada = null;
    try {
        fichaVerificada = await extraerMapaProcesalVerificadoCAJ({
            contextoExpediente,
            tipoEscritoSolicitado,
            escritoBase,
            nombreEscritoBase,
            informePrevio,
            normativaVerificada
        });
    } catch (errFicha) {
        console.warn('⚠️ No se pudo generar el Mapa Procesal Verificado JSON, continuando con contexto directo:', errFicha.message);
        fichaVerificada = null;
    }

    const usarModoPlantillaDocx = Boolean(
        modelo &&
        modelo.esPlantillaConMarcadores &&
        Buffer.isBuffer(modelo.buffer) &&
        modelo.inspeccionDocx &&
        modelo.inspeccionDocx.esPlantillaConMarcadores
    );

    try {
        if (usarModoPlantillaDocx) {
            return await ejecutarModoPlantillaDocxCAJ({
                caso,
                tipoEscritoSolicitado,
                modelo,
                contextoExpediente,
                escritoBase,
                nombreEscritoBase,
                informePrevio,
                normativaVerificada,
                fichaVerificada
            });
        }

        return await ejecutarModoRedaccionInteligenteCAJ({
            caso,
            tipoEscritoSolicitado,
            modelo,
            contextoExpediente,
            escritoBase,
            nombreEscritoBase,
            informePrevio,
            normativaVerificada,
            fichaVerificada
        });
    } catch (error) {
        const detalle = error.response ? JSON.stringify(error.response.data) : error.message;
        throw new Error(`Error al confeccionar escrito judicial: ${detalle}`);
    }
}

async function confeccionarEscritoJudicial(caso, tipoEscritoSolicitado, informePrevio, opciones = {}) {
    const resultado = await confeccionarEscritoDual(
        caso,
        tipoEscritoSolicitado,
        informePrevio,
        opciones
    );
    return resultado.escrito;
}

module.exports = {
    aplicarPlantillaEncabezadoCAJ,
    analizarMensajeWhatsAppCAJ,
    generarInformeJuridico,
    confeccionarEscritoJudicial,
    confeccionarEscritoDual,
    generarDictamenYEscrito: async (caso, tipo, opciones = {}) => {
        const inf = await generarInformeJuridico(caso, opciones);
        const esc = await confeccionarEscritoJudicial(caso, tipo, inf, opciones);
        return { informe: inf, escrito: esc };
    }
};