require('dotenv').config();
const fs = require('fs');
const path = require('path');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const OpenAI = require('openai');
const { db } = require('./firebase_caj');
const { FieldValue } = require('firebase-admin/firestore');

const openai = new OpenAI({
    apiKey: process.env.OPENROUTER_API_KEY,
    baseURL: 'https://openrouter.ai/api/v1'
});

const MODELO_VISION = process.env.MODELO_VISION || 'openai/gpt-4o-mini';

function normalizarTextoExtraido(texto) {
    return String(texto || '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function detectarSiEsEbookJudicial(nombreOriginal, texto) {
    const nombre = String(nombreOriginal || '').toLowerCase();
    const muestra = String(texto || '').slice(0, 12000);
    const senalesNombre = /ebook|carpeta[_\s-]?judicial|expediente[_\s-]?completo/.test(nombre);
    let senalesContenido = 0;
    if (/tabla de contenidos/i.test(muestra)) senalesContenido += 2;
    if (/litigantes/i.test(muestra) && /caratulado/i.test(muestra)) senalesContenido += 2;
    if (/estado administrativo/i.test(muestra) || /estado procesal/i.test(muestra)) senalesContenido += 1;
    if ((String(texto || '').match(/\(Folio\s+\d+\)/gi) || []).length >= 3) senalesContenido += 2;
    return senalesNombre || senalesContenido >= 3;
}

function detectarSiEsBorradorInterno(nombreOriginal) {
    const nombre = String(nombreOriginal || '').toLowerCase();
    return /\b(minuta|borrador|plantilla|modelo|escrito_?caj|contestacion_?borrador)\b/.test(nombre);
}

function detectarDatosCausaPorRegex(texto) {
    const cabeza = String(texto || '').slice(0, 16000);
    const extraer = (regex) => {
        const m = cabeza.match(regex);
        return m && m[1] ? String(m[1]).replace(/\s+/g, ' ').trim() : '';
    };

    const rit = extraer(/\b(?:RIT|ROL)\s*[:\-]?\s*([A-Z]-\d{1,6}-\d{4})\b/i);
    const ruc = extraer(/\bRUC\s*[:\-]?\s*(\d{2}-\d-\d{6,8}-[\dkK]|\d{8,12}-[\dkK])\b/i);
    const caratula = extraer(/\bCaratulado\s*[:\-]?\s*([^\n]{3,90})/i);
    const materia = extraer(/\bMateria\s*[:\-]?\s*([^\n]{3,90})/i);
    const etapa = extraer(/\bEtapa\s*[:\-]?\s*([^\n]{3,70})/i);
    const tribunal = extraer(/(Juzgado\s+de\s+[^\n]{3,70}|Tribunal\s+de\s+[^\n]{3,70}|Corte\s+de\s+Apelaciones\s+de\s+[^\n]{3,60})/i);

    return {
        tribunal,
        rit,
        ruc,
        caratula,
        materia,
        etapa
    };
}

function construirMuestraInteligenteParaIA(texto, limiteTotal = 26000) {
    const limpio = normalizarTextoExtraido(texto);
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

    return `${inicio}\n\n[SEGMENTO INTERMEDIO DEL EXPEDIENTE OMITIDO EN MUESTRA]\n\n${medio}\n\n[ULTIMOS FOLIOS Y RESOLUCIONES MAS RECIENTES]\n\n${cierre}`;
}

async function analizarDocumento(bufferArchivo, mimeType, nombreOriginal) {
    try {
        const mime = String(mimeType || '').toLowerCase();
        const nombreLower = String(nombreOriginal || '').toLowerCase();
        const extension = path.extname(nombreLower) || '';
        const esPdf = mime === 'application/pdf' || extension === '.pdf';
        const esDocx =
            mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
            extension === '.docx';
        const esImagen = mime.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(nombreLower);

        let textoExtraido = '';
        let totalPaginas = 0;

        if (esPdf) {
            console.log(`📄 Extrayendo texto digital del PDF: ${nombreOriginal}...`);
            const dataPdf = await pdfParse(bufferArchivo);
            textoExtraido = normalizarTextoExtraido(dataPdf?.text || '');
            totalPaginas = Number(dataPdf?.numpages || 0);
        } else if (esDocx) {
            console.log(`📝 Extrayendo texto del DOCX: ${nombreOriginal}...`);
            const dataDocx = await mammoth.extractRawText({ buffer: bufferArchivo });
            textoExtraido = normalizarTextoExtraido(dataDocx?.value || '');
        }

        const esEbook = esPdf && detectarSiEsEbookJudicial(nombreOriginal, textoExtraido);
        const esBorrador = !esEbook && detectarSiEsBorradorInterno(nombreOriginal);
        const datosRegex = textoExtraido ? detectarDatosCausaPorRegex(textoExtraido) : {};

        const promptSistema = `Eres un Perito y Asistente Forense de la Corporación de Asistencia Judicial (CAJ) en Chile.
Tu misión es examinar el documento acompañado, clasificarlo con rigor procesal y extraer sus datos verificables.

Debes responder OBLIGATORIAMENTE en formato JSON válido con esta estructura exacta:
{
  "tipo_documento": "Ebook / Expediente Judicial | Resolución Judicial | Demanda / Escrito | Certificado de Antecedentes | Certificado de Nacimiento | Certificado de Matrimonio | Acta de Mediación | Liquidación de Sueldo | Comprobante de Gasto | Cédula de Identidad | Captura de Mensajes | Borrador / Minuta Interna | Otro Documento",
  "rol_sugerido": "expediente_ebook | prueba_documental | borrador_interno",
  "datos_causa_detectados": {
    "tribunal": "",
    "rit": "",
    "ruc": "",
    "caratula": "",
    "materia": "",
    "etapa": "",
    "ultima_resolucion": ""
  },
  "datos_clave": {
    "rut_identificados": [],
    "personas_mencionadas": [],
    "domicilios_identificados": [],
    "fechas_relevantes": [],
    "montos_o_cifras": []
  },
  "resumen_probatorio": "Explicación concisa de qué contiene el documento y qué hechos relevantes acredita. Si es un Ebook judicial, resume cronológicamente los hitos clave, medidas cautelares vigentes y el contenido exacto de la última resolución.",
  "glosa_para_otrosi": "Glosa formal limpia para acompañar como prueba en tribunales chilenos. Si es un Ebook completo o un borrador interno, deja claro que no se ofrece íntegro sino los folios pertinentes.",
  "texto_relevante_ocr": "Solo si fue una fotografía/imagen: transcribe aquí de forma concisa el texto legible más relevante (máximo 1500 caracteres). Si fue PDF/DOCX deja cadena vacía."
}`;

        const mensajes = [{ role: 'system', content: promptSistema }];

        if (esPdf || esDocx) {
            const muestraTexto = construirMuestraInteligenteParaIA(textoExtraido, esEbook ? 30000 : 18000);
            const avisoEscaneado = !muestraTexto
                ? 'ADVERTENCIA: El archivo no contiene texto digital seleccionable (posible PDF escaneado).'
                : '';

            mensajes.push({
                role: 'user',
                content: `Archivo: ${nombreOriginal} (${esPdf ? `PDF, ${totalPaginas || 'N/D'} páginas` : 'DOCX'}).
${esEbook ? 'CLASIFICACIÓN PRELIMINAR: Posible Ebook / Expediente Judicial del Poder Judicial chileno. Extrae con máxima precisión RIT, RUC, Tribunal, Carátula, litigantes con RUT y domicilios, estado procesal y la última resolución dictada.' : ''}
${avisoEscaneado}

CONTENIDO EXTRAÍDO:
"""
${muestraTexto || '[SIN TEXTO DIGITAL EXTRAÍBLE]'}
"""`
            });
        } else if (esImagen) {
            console.log(`📸 Analizando imagen mediante visión artificial: ${nombreOriginal}...`);
            const mimeSeguro = mime.startsWith('image/') ? mime : 'image/jpeg';
            const base64Image = bufferArchivo.toString('base64');
            mensajes.push({
                role: 'user',
                content: [
                    { type: 'text', text: `Examina esta fotografía de documento chileno (${nombreOriginal}), clasifícala y transcribe el texto clave en texto_relevante_ocr:` },
                    {
                        type: 'image_url',
                        image_url: { url: `data:${mimeSeguro};base64,${base64Image}` }
                    }
                ]
            });
        } else {
            throw new Error(`Formato de archivo no soportado para análisis documental: ${nombreOriginal}`);
        }

        const respuesta = await openai.chat.completions.create({
            model: MODELO_VISION,
            messages: mensajes,
            response_format: { type: 'json_object' },
            temperature: 0.1,
            max_tokens: esEbook ? 2200 : 1100
        });

        const analisis = JSON.parse(respuesta.choices[0].message.content);
        const ocrCompacto = esImagen
            ? normalizarTextoExtraido(analisis.texto_relevante_ocr || '').slice(0, 1800)
            : '';

        const rolFinal = esEbook
            ? 'expediente_ebook'
            : (esBorrador
                ? 'borrador_interno'
                : (['expediente_ebook', 'prueba_documental', 'borrador_interno'].includes(analisis.rol_sugerido)
                    ? analisis.rol_sugerido
                    : 'prueba_documental'));

        const datosCausaIA = analisis.datos_causa_detectados && typeof analisis.datos_causa_detectados === 'object'
            ? analisis.datos_causa_detectados
            : {};

        analisis.datos_causa_detectados = {
            tribunal: String(datosCausaIA.tribunal || datosRegex.tribunal || '').trim(),
            rit: String(datosCausaIA.rit || datosRegex.rit || '').trim(),
            ruc: String(datosCausaIA.ruc || datosRegex.ruc || '').trim(),
            caratula: String(datosCausaIA.caratula || datosRegex.caratula || '').trim(),
            materia: String(datosCausaIA.materia || datosRegex.materia || '').trim(),
            etapa: String(datosCausaIA.etapa || datosRegex.etapa || '').trim(),
            ultima_resolucion: String(datosCausaIA.ultima_resolucion || '').trim()
        };

        delete analisis.texto_relevante_ocr;
        analisis.es_ebook = rolFinal === 'expediente_ebook';
        analisis.rol_documental = rolFinal;
        analisis.incluir_en_prueba = rolFinal === 'prueba_documental';
        analisis.extension = extension;
        analisis.mime_type = mime;
        analisis.total_paginas = totalPaginas || null;
        analisis.texto_extraido = ocrCompacto;
        analisis.nombre_archivo = nombreOriginal;
        analisis.fecha_analisis = new Date().toISOString();

        return analisis;

    } catch (error) {
        console.error('❌ Error al analizar documento probatorio:', error.message);
        throw error;
    }
}

/**
 * Guarda los antecedentes extraídos dentro del caso correspondiente en Firestore.
 */
async function guardarDocumentoEnCaso(idCaso, infoDocumento) {
    try {
        await db.collection('casos_caj').doc(idCaso).update({
            documentos_probatorios: FieldValue.arrayUnion(infoDocumento),
            fecha_actualizacion: FieldValue.serverTimestamp()
        });
        console.log(`✅ Evidencia documental anexada exitosamente al caso ${idCaso}`);
    } catch (error) {
        console.error("❌ Error al anexar documento en Firebase:", error.message);
        throw error;
    }
}

module.exports = {
    analizarDocumento,
    guardarDocumentoEnCaso
};