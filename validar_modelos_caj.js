'use strict';

// ALUCILEX - VALIDADOR DOCUMENTAL CAJ
// No accede a Firebase ni modifica archivos.

const mammoth = require('mammoth');
const pdfParse = require('pdf-parse');

const MAX_BYTES = 15 * 1024 * 1024;

async function validarModeloDocumental(buffer, nombreArchivo) {
    if (
        !Buffer.isBuffer(buffer) ||
        buffer.length === 0 ||
        buffer.length > MAX_BYTES
    ) {
        throw new Error('Tamano de archivo invalido');
    }

    const nombre = String(nombreArchivo || '').trim();

    if (
        !nombre ||
        nombre.length > 180 ||
        /[\/\\\x00-\x1f]/.test(nombre)
    ) {
        throw new Error('Nombre de archivo invalido');
    }

    const extension = nombre
        .slice(nombre.lastIndexOf('.'))
        .toLowerCase();

    if (!['.pdf', '.docx'].includes(extension)) {
        throw new Error('Formato no permitido');
    }

    let texto = '';

    if (extension === '.docx') {
        if (
            buffer.length < 4 ||
            buffer[0] !== 0x50 ||
            buffer[1] !== 0x4b ||
            buffer[2] !== 0x03 ||
            buffer[3] !== 0x04
        ) {
            throw new Error('DOCX invalido');
        }

        try {
            const resultado = await mammoth.extractRawText({
                buffer
            });

            texto = resultado.value || '';
        } catch (error) {
            throw new Error('No se pudo interpretar el Word');
        }
    }

    if (extension === '.pdf') {
        if (
            buffer.subarray(0, 5).toString('ascii') !== '%PDF-'
        ) {
            throw new Error('PDF invalido');
        }

        try {
            const resultado = await pdfParse(buffer);
            texto = resultado.text || '';
        } catch (error) {
            throw new Error('No se pudo interpretar el PDF');
        }
    }

    // Un documento escaneado puede carecer de texto
    // extraible; eso no significa necesariamente que
    // este corrupto. Se informa para posterior revision.
    return {
        valido: true,
        formato: extension,
        tieneTextoExtraible: texto.trim().length > 0,
        caracteresExtraidos: texto.trim().length,
        requiereRevision: texto.trim().length === 0
    };
}

module.exports = {
    validarModeloDocumental
};