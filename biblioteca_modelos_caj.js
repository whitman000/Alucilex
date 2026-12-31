'use strict';

// ALUCILEX - BIBLIOTECA COMPARTIDA DE MODELOS CAJ V1
// Los modelos son comunes a los asesores autorizados.
// La clasificacion definitiva siempre es humana.

const crypto = require('crypto');
const { db, storageBucket } = require('./firebase_caj');
const {
    validarModeloDocumental,
    extraerTextoDesdeBuffer
} = require('./validar_modelos_caj');

const COLECCION = 'modelos_judiciales_caj';
const LIMITE = 15 * 1024 * 1024;

const FORMATOS = {
    '.pdf': 'application/pdf',
    '.docx':
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
};

function servicios() {
    if (!db || !storageBucket) {
        throw new Error('Firebase no disponible');
    }
}

function validarUid(uid) {
    const valor = String(uid || '').trim();

    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(valor)) {
        throw new Error('Usuario invalido');
    }

    return valor;
}

function validarId(id) {
    if (
        typeof id !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
    ) {
        throw new Error('Identificador invalido');
    }

    return id;
}

function validarArchivo(nombre, buffer) {
    const archivo = String(nombre || '').trim();

    if (
        !archivo ||
        archivo.length > 180 ||
        /[\/\\\x00-\x1f]/.test(archivo)
    ) {
        throw new Error('Nombre de archivo invalido');
    }

    if (
        !Buffer.isBuffer(buffer) ||
        buffer.length === 0 ||
        buffer.length > LIMITE
    ) {
        throw new Error('Archivo vacio o superior a 15 MB');
    }

    const extension = archivo
        .slice(archivo.lastIndexOf('.'))
        .toLowerCase();

    if (!FORMATOS[extension]) {
        throw new Error('Solo se admiten PDF y DOCX');
    }

    const esPdf =
        buffer.subarray(0, 5).toString('ascii') === '%PDF-';

    const esZip =
        buffer.length >= 4 &&
        buffer[0] === 0x50 &&
        buffer[1] === 0x4b &&
        buffer[2] === 0x03 &&
        buffer[3] === 0x04;

    if (
        (extension === '.pdf' && !esPdf) ||
        (extension === '.docx' && !esZip)
    ) {
        throw new Error('Firma de archivo no valida');
    }

    return {
        nombre: archivo,
        extension,
        mimeType: FORMATOS[extension]
    };
}

function validarTexto(texto, campo, maximo = 100) {
    const valor = String(texto || '').trim();

    if (!valor || valor.length > maximo) {
        throw new Error(`${campo} invalido`);
    }

    return valor;
}

function referencia(id) {
    return db.collection(COLECCION).doc(validarId(id));
}

function ficha(id, datos) {
    return {
        id,
        nombre: datos.nombre,
        titulo: datos.titulo || datos.nombre,
        tipo: datos.tipo || null,
        estado: datos.estado,
        formato: datos.formato,
        tamano: datos.tamano,
        creadoPor: datos.creadoPor,
        clasificadoPor: datos.clasificadoPor || null,
        creadoEn: datos.creadoEn,
        actualizadoEn: datos.actualizadoEn
    };
}

// 1. SUBIR UN MODELO SIN CLASIFICAR
async function guardarModelo({
    uid,
    nombreArchivo,
    buffer
}) {
    servicios();

    const usuario = validarUid(uid);
    const archivo = validarArchivo(nombreArchivo, buffer);

    // Validar el contenido real antes de escribir en Firebase.
    const validacion = await validarModeloDocumental(
        buffer,
        archivo.nombre
    );

    const id = crypto.randomUUID();
    const ruta =
        `modelos_judiciales_caj/${id}/original${archivo.extension}`;

    const original = storageBucket.file(ruta);
    const ahora = new Date();

    const datos = {
        nombre: archivo.nombre,
        titulo: archivo.nombre,
        tipo: null,
        estado: 'pendiente_clasificacion',
        formato: archivo.extension,
        mimeType: archivo.mimeType,
        tamano: buffer.length,
        sha256: crypto
            .createHash('sha256')
            .update(buffer)
            .digest('hex'),
        storage_path: ruta,
        creadoPor: usuario,
        clasificadoPor: null,
        creadoEn: ahora,
        actualizadoEn: ahora
    };

    await original.save(buffer, {
        resumable: false,
        metadata: {
            contentType: archivo.mimeType,
            cacheControl: 'private, no-store'
        }
    });

    try {
        await referencia(id).create(datos);
    } catch (error) {
        await original.delete().catch(() => {});
        throw error;
    }

    return ficha(id, datos);
}

// 2. CLASIFICACION CONFIRMADA POR UN HUMANO
async function clasificarModelo({
    uid,
    id,
    tipo,
    titulo
}) {
    servicios();

    const usuario = validarUid(uid);
    const clase = validarTexto(tipo, 'Tipo de escrito', 100);
    const nombre = validarTexto(titulo, 'Titulo', 180);

    const ref = referencia(id);

    return db.runTransaction(async transaccion => {
        const documento = await transaccion.get(ref);

        if (!documento.exists) {
            throw new Error('Modelo no encontrado');
        }

        const previo = documento.data();

        if (previo.estado !== 'pendiente_clasificacion') {
            throw new Error(
                'El modelo ya fue clasificado'
            );
        }

        const cambios = {
            tipo: clase,
            titulo: nombre,
            estado: 'disponible',
            clasificadoPor: usuario,
            actualizadoEn: new Date()
        };

        transaccion.update(ref, cambios);

        return ficha(id, { ...previo, ...cambios });
    });
}

// 3. LISTAR MODELOS DISPONIBLES PARA TODOS
async function listarModelos() {
    servicios();

    const resultado = await db
        .collection(COLECCION)
        .where('estado', '==', 'disponible')
        .get();

    return resultado.docs
        .map(doc => ficha(doc.id, doc.data()))
        .sort((a, b) =>
            (a.tipo || '').localeCompare(
                b.tipo || '',
                'es'
            )
        );
}

// 4. LISTAR MODELOS PENDIENTES DE CLASIFICAR
async function listarPendientes() {
    servicios();

    const resultado = await db
        .collection(COLECCION)
        .where('estado', '==', 'pendiente_clasificacion')
        .get();

    return resultado.docs
        .map(doc => ficha(doc.id, doc.data()));
}

// 5. OBTENER INFORMACION DE UN MODELO
async function obtenerModelo(id) {
    servicios();

    const documento = await referencia(id).get();

    if (!documento.exists) {
        throw new Error('Modelo no encontrado');
    }

    return ficha(documento.id, documento.data());
}

// 6. RECUPERAR EL ORIGINAL SIN MODIFICARLO
async function descargarOriginal(id) {
    servicios();

    const documento = await referencia(id).get();

    if (!documento.exists) {
        throw new Error('Modelo no encontrado');
    }

    const datos = documento.data();

    const rutaEsperada =
        `modelos_judiciales_caj/${id}/original${datos.formato}`;

    if (datos.storage_path !== rutaEsperada) {
        throw new Error('Ruta de almacenamiento invalida');
    }

    const [buffer] = await storageBucket
        .file(rutaEsperada)
        .download();

    return {
        nombre: datos.nombre,
        mimeType: datos.mimeType || FORMATOS[datos.formato] || 'application/octet-stream',
        buffer
    };
}

// 7. EXTRAER TEXTO DE UN MODELO PARA REDACCION IA
async function obtenerTextoModelo(id) {
    servicios();

    const documento = await referencia(id).get();

    if (!documento.exists) {
        throw new Error('Modelo no encontrado');
    }

    const datos = documento.data();

    const rutaEsperada =
        `modelos_judiciales_caj/${id}/original${datos.formato}`;

    if (datos.storage_path !== rutaEsperada) {
        throw new Error('Ruta de almacenamiento invalida');
    }

    const [buffer] = await storageBucket
        .file(rutaEsperada)
        .download();

    const extraccion = await extraerTextoDesdeBuffer(
        buffer,
        datos.nombre
    );

    const { inspeccionarMarcadoresDocx } = require('./motor_plantillas_docx_caj');
    const esDocx = String(datos.formato || '').toLowerCase() === '.docx';
    const inspeccionDocx = esDocx
        ? inspeccionarMarcadoresDocx(buffer)
        : {
            esPlantillaConMarcadores: false,
            delimitadores: { start: '{', end: '}' },
            camposSimples: [],
            bucles: [],
            condicionales: [],
            totalMarcadores: 0,
            totalCoincidencias: 0
        };

    return {
        id: documento.id,
        nombre: datos.nombre || `${datos.titulo || 'modelo'}${datos.formato || ''}`,
        titulo: datos.titulo || datos.nombre,
        tipo: datos.tipo || 'Modelo Judicial',
        formato: datos.formato,
        texto: extraccion.texto || '',
        buffer: esDocx ? buffer : null,
        inspeccionDocx,
        esPlantillaConMarcadores: Boolean(inspeccionDocx.esPlantillaConMarcadores)
    };
}

// 8. ELIMINAR UN MODELO DE STORAGE Y FIRESTORE
async function eliminarModelo({
    uid,
    id,
    esCoordinador = false
}) {
    servicios();

    const usuario = validarUid(uid);
    const ref = referencia(id);
    const documento = await ref.get();

    if (!documento.exists) {
        throw new Error('Modelo no encontrado');
    }

    const datos = documento.data();

    if (
        datos.estado !== 'pendiente_clasificacion' &&
        !esCoordinador &&
        datos.creadoPor !== usuario
    ) {
        throw new Error(
            'Solo un coordinador o el autor puede eliminar un modelo habilitado'
        );
    }

    const rutaEsperada =
        `modelos_judiciales_caj/${id}/original${datos.formato}`;

    if (datos.storage_path === rutaEsperada) {
        await storageBucket
            .file(rutaEsperada)
            .delete({ ignoreNotFound: true });
    }

    await ref.delete();

    return {
        id: documento.id,
        nombre: datos.nombre,
        titulo: datos.titulo || datos.nombre
    };
}

module.exports = {
    guardarModelo,
    clasificarModelo,
    listarModelos,
    listarPendientes,
    obtenerModelo,
    descargarOriginal,
    obtenerTextoModelo,
    eliminarModelo
};   