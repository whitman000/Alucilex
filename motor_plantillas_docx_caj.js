const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');
const mammoth = require('mammoth');

const REGEX_NOMBRE_MARCADOR = /^[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9_.\- ]{1,64}$/;

function esBufferDocxValido(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
        return false;
    }
    if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
        return false;
    }
    try {
        const zip = new PizZip(buffer);
        return Boolean(zip.file('word/document.xml'));
    } catch {
        return false;
    }
}

function decodificarEntidadesXml(cadena) {
    return String(cadena || '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
}

function extraerParrafosDesdeXmlWord(xml) {
    const parrafos = [];
    const regexParrafo = /<w:p\b[\s\S]*?<\/w:p>/g;
    let matchParrafo;

    while ((matchParrafo = regexParrafo.exec(xml)) !== null) {
        const bloqueParrafo = matchParrafo[0];
        const regexTexto = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
        let matchTexto;
        let textoParrafo = '';

        while ((matchTexto = regexTexto.exec(bloqueParrafo)) !== null) {
            textoParrafo += decodificarEntidadesXml(matchTexto[1]);
        }

        if (textoParrafo.trim()) {
            parrafos.push(textoParrafo);
        }
    }

    return parrafos;
}

function esNombreMarcadorValido(nombre) {
    const limpio = String(nombre || '').trim();
    if (!limpio || limpio.length > 64) {
        return false;
    }
    if (!REGEX_NOMBRE_MARCADOR.test(limpio)) {
        return false;
    }
    const palabras = limpio.split(/\s+/).filter(Boolean);
    if (palabras.length > 5) {
        return false;
    }
    return true;
}

function analizarTokensEnParrafos(parrafos, dobleLlave) {
    const regex = dobleLlave
        ? /\{\{([^{}\r\n]{1,70})\}\}/g
        : /\{([^{}\r\n]{1,70})\}/g;

    const camposSimplesSet = new Set();
    const mapaSecciones = new Map();
    const seccionesInvertidas = new Set();
    const pila = [];
    let totalCoincidencias = 0;

    for (const parrafo of parrafos) {
        regex.lastIndex = 0;
        let match;

        while ((match = regex.exec(parrafo)) !== null) {
            const bruto = String(match[1] || '').trim();
            if (!bruto) {
                continue;
            }

            const prefijo = bruto[0];
            if (prefijo === '#' || prefijo === '^' || prefijo === '/') {
                const nombreSeccion = bruto.slice(1).trim();
                if (!esNombreMarcadorValido(nombreSeccion)) {
                    continue;
                }
                totalCoincidencias += 1;

                if (prefijo === '#') {
                    if (!mapaSecciones.has(nombreSeccion)) {
                        mapaSecciones.set(nombreSeccion, new Set());
                    }
                    pila.push(nombreSeccion);
                } else if (prefijo === '^') {
                    seccionesInvertidas.add(nombreSeccion);
                    pila.push(nombreSeccion);
                } else if (prefijo === '/') {
                    const idx = pila.lastIndexOf(nombreSeccion);
                    if (idx !== -1) {
                        pila.splice(idx, 1);
                    }
                }
                continue;
            }

            if (!esNombreMarcadorValido(bruto)) {
                continue;
            }

            totalCoincidencias += 1;

            if (pila.length > 0) {
                const seccionActiva = pila[pila.length - 1];
                if (mapaSecciones.has(seccionActiva)) {
                    mapaSecciones.get(seccionActiva).add(bruto);
                } else {
                    camposSimplesSet.add(bruto);
                }
            } else {
                camposSimplesSet.add(bruto);
            }
        }
    }

    const bucles = [];
    const condicionales = [];

    for (const [nombre, subcamposSet] of mapaSecciones.entries()) {
        const subcampos = Array.from(subcamposSet);
        if (subcampos.length > 0) {
            bucles.push({
                nombre,
                campos: subcampos
            });
        } else {
            condicionales.push(nombre);
        }
    }

    for (const nombreInv of seccionesInvertidas) {
        if (!mapaSecciones.has(nombreInv) && !condicionales.includes(nombreInv)) {
            condicionales.push(nombreInv);
        }
    }

    const camposSimples = Array.from(camposSimplesSet);
    const totalUnicos = camposSimples.length + bucles.length + condicionales.length;

    return {
        esPlantillaConMarcadores: totalUnicos > 0,
        delimitadores: dobleLlave
            ? { start: '{{', end: '}}' }
            : { start: '{', end: '}' },
        camposSimples,
        bucles,
        condicionales,
        totalMarcadores: totalUnicos,
        totalCoincidencias
    };
}

function inspeccionarMarcadoresDocx(buffer) {
    const resultadoVacio = {
        esPlantillaConMarcadores: false,
        delimitadores: { start: '{', end: '}' },
        camposSimples: [],
        bucles: [],
        condicionales: [],
        totalMarcadores: 0,
        totalCoincidencias: 0
    };

    if (!esBufferDocxValido(buffer)) {
        return resultadoVacio;
    }

    const zip = new PizZip(buffer);
    const nombresXml = Object.keys(zip.files).filter((nombre) =>
        nombre === 'word/document.xml' ||
        /^word\/header\d*\.xml$/i.test(nombre) ||
        /^word\/footer\d*\.xml$/i.test(nombre)
    );

    const parrafos = [];
    for (const nombreXml of nombresXml) {
        const archivo = zip.file(nombreXml);
        if (!archivo) {
            continue;
        }
        const contenidoXml = archivo.asText();
        parrafos.push(...extraerParrafosDesdeXmlWord(contenidoXml));
    }

    const analisisDoble = analizarTokensEnParrafos(parrafos, true);
    if (analisisDoble.esPlantillaConMarcadores) {
        return analisisDoble;
    }

    return analizarTokensEnParrafos(parrafos, false);
}

function sanitizarTextoPlantilla(valor) {
    if (valor === null || valor === undefined) {
        return '';
    }
    if (typeof valor === 'boolean' || typeof valor === 'number') {
        return String(valor);
    }
    if (Array.isArray(valor)) {
        return valor
            .map((item) => sanitizarTextoPlantilla(item))
            .filter(Boolean)
            .join('\n');
    }
    if (typeof valor === 'object') {
        return JSON.stringify(valor);
    }
    return String(valor)
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .trim();
}

function buscarClaveFlexible(objeto, claveObjetivo) {
    if (!objeto || typeof objeto !== 'object') {
        return undefined;
    }
    if (Object.prototype.hasOwnProperty.call(objeto, claveObjetivo)) {
        return objeto[claveObjetivo];
    }
    const normalizar = (s) => String(s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');

    const objetivoNorm = normalizar(claveObjetivo);
    for (const clave of Object.keys(objeto)) {
        if (normalizar(clave) === objetivoNorm) {
            return objeto[clave];
        }
    }
    return undefined;
}

function normalizarDatosParaPlantilla(datosRaw, inspeccion) {
    const origen = datosRaw && typeof datosRaw === 'object' ? datosRaw : {};
    const salida = {};

    for (const campo of (inspeccion.camposSimples || [])) {
        const valor = buscarClaveFlexible(origen, campo);
        salida[campo] = sanitizarTextoPlantilla(valor);
    }

    for (const cond of (inspeccion.condicionales || [])) {
        const valor = buscarClaveFlexible(origen, cond);
        if (typeof valor === 'boolean') {
            salida[cond] = valor;
        } else {
            const textoCond = sanitizarTextoPlantilla(valor);
            salida[cond] = textoCond || false;
        }
    }

    for (const bucle of (inspeccion.bucles || [])) {
        const valorLista = buscarClaveFlexible(origen, bucle.nombre);
        const arregloRaw = Array.isArray(valorLista) ? valorLista : [];
        salida[bucle.nombre] = arregloRaw
            .filter((fila) => fila && typeof fila === 'object')
            .map((fila) => {
                const filaLimpia = {};
                for (const subcampo of bucle.campos) {
                    const valSub = buscarClaveFlexible(fila, subcampo);
                    filaLimpia[subcampo] = sanitizarTextoPlantilla(valSub);
                }
                return filaLimpia;
            });
    }

    return salida;
}

function formatearErrorDocxtemplater(error) {
    if (error && error.properties && Array.isArray(error.properties.errors) && error.properties.errors.length > 0) {
        const detalles = error.properties.errors
            .slice(0, 5)
            .map((errItem) => {
                const explicacion = errItem?.properties?.explanation || errItem?.message || 'Error de etiqueta';
                const tag = errItem?.properties?.xtag ? ` (${errItem.properties.xtag})` : '';
                return `${explicacion}${tag}`;
            })
            .join('; ');
        return `Error en la sintaxis de marcadores de la plantilla DOCX: ${detalles}`;
    }
    return error && error.message
        ? `Error al ensamblar plantilla DOCX: ${error.message}`
        : 'Error desconocido al ensamblar plantilla DOCX.';
}

async function ensamblarDocxDesdePlantilla(bufferPlantilla, datosRaw, inspeccionPrevia = null) {
    if (!esBufferDocxValido(bufferPlantilla)) {
        throw new Error('La plantilla proporcionada no es un archivo DOCX válido.');
    }

    const inspeccion = inspeccionPrevia || inspeccionarMarcadoresDocx(bufferPlantilla);
    if (!inspeccion.esPlantillaConMarcadores) {
        throw new Error('La plantilla DOCX no contiene marcadores detectables para ensamblado automático.');
    }

    const datosNormalizados = normalizarDatosParaPlantilla(datosRaw, inspeccion);

    let bufferFinal;
    try {
        const zip = new PizZip(bufferPlantilla);
        const doc = new Docxtemplater(zip, {
            paragraphLoop: true,
            linebreaks: true,
            delimiters: inspeccion.delimitadores,
            nullGetter: () => ''
        });
        doc.render(datosNormalizados);
        bufferFinal = doc.getZip().generate({
            type: 'nodebuffer',
            compression: 'DEFLATE'
        });
    } catch (error) {
        throw new Error(formatearErrorDocxtemplater(error));
    }

    let textoExtraido = '';
    try {
        const extraccion = await mammoth.extractRawText({ buffer: bufferFinal });
        textoExtraido = String(extraccion?.value || '').trim();
    } catch {
        textoExtraido = '';
    }

    return {
        buffer: bufferFinal,
        textoExtraido,
        datosAplicados: datosNormalizados,
        inspeccion
    };
}

module.exports = {
    esBufferDocxValido,
    inspeccionarMarcadoresDocx,
    normalizarDatosParaPlantilla,
    ensamblarDocxDesdePlantilla
};