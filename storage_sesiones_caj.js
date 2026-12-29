'use strict';

const crypto = require('crypto');
const { storageBucket, db } = require('./firebase_caj');

const BASE = 'alucilex/sesiones_cifradas';

function validarSesion(sessionId) {
    if (
        typeof sessionId !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)
    ) {
        throw new Error('Identificador de sesion invalido');
    }
    return sessionId;
}

function obtenerBucket() {
    if (!storageBucket) {
        throw new Error('Firebase Storage no disponible');
    }
    return storageBucket;
}

function validarPaquete(paquete) {
    if (
        !paquete ||
        paquete.version !== 1 ||
        paquete.algoritmo !== 'aes-256-gcm' ||
        !['iv', 'tag', 'datos'].every(
            campo => typeof paquete[campo] === 'string'
        )
    ) {
        throw new Error('Paquete cifrado invalido');
    }
}

async function guardarRespaldo(sessionId, paquete) {
    validarSesion(sessionId);
    validarPaquete(paquete);

    const version = crypto.randomUUID();
    const ruta = `${BASE}/${sessionId}/${version}.json`;

    const archivo = obtenerBucket().file(ruta);

    const contenido = JSON.stringify({
        formato: 1,
        sessionId,
        version,
        paquete
    });

    await archivo.save(contenido, {
        resumable: false,
        contentType: 'application/json',
        preconditionOpts: {
            ifGenerationMatch: 0
        }
    });

    return { sessionId, version };
}

async function obtenerRespaldo(sessionId, version) {
    validarSesion(sessionId);

    if (
        typeof version !== 'string' ||
        !/^[0-9a-f-]{36}$/i.test(version)
    ) {
        throw new Error('Version invalida');
    }

    const ruta = `${BASE}/${sessionId}/${version}.json`;
    const archivo = obtenerBucket().file(ruta);

    const [contenido] = await archivo.download();

    const respaldo = JSON.parse(contenido.toString('utf8'));

    if (
        respaldo.formato !== 1 ||
        respaldo.sessionId !== sessionId ||
        respaldo.version !== version
    ) {
        throw new Error('Respaldo no corresponde a la sesion');
    }

    validarPaquete(respaldo.paquete);

    podarRespaldosAntiguos(sessionId, version, 2).catch(error => {
        console.warn(`[CAJ STORAGE PODA] Fallo asincrono al iniciar ${sessionId}: ${error.message}`);
    });

    return respaldo.paquete;
}

async function listarRespaldos(sessionId) {
    validarSesion(sessionId);

    const [archivos] = await obtenerBucket().getFiles({
        prefix: `${BASE}/${sessionId}/`
    });

    return archivos
        .map(archivo => archivo.name.split('/').pop())
        .filter(nombre =>
            /^[0-9a-f-]{36}\.json$/i.test(nombre)
        )
        .map(nombre => nombre.slice(0, -5));
}

function referenciaManifiesto(sessionId) {
    validarSesion(sessionId);
    if (!db) throw new Error('Firestore no disponible');
    return db.collection('estado_respaldos_whatsapp_caj').doc(sessionId);
}
async function obtenerEstadoRespaldo(sessionId) {
    const doc = await referenciaManifiesto(sessionId).get();
    return doc.exists ? doc.data() : null;
}
const podasEnCurso = new Set();

async function podarRespaldosAntiguos(sessionId, versionActiva, maxConservar = 2) {
    validarSesion(sessionId);
    if (podasEnCurso.has(sessionId)) {
        return { omitido: true, eliminados: 0 };
    }

    podasEnCurso.add(sessionId);
    try {
        const prefijo = `${BASE}/${sessionId}/`;
        console.log(`[CAJ STORAGE PODA] Iniciando revision en ${prefijo}...`);

        const conservar = new Set([`${prefijo}${versionActiva}.json`]);
        try {
            const estadoActual = await obtenerEstadoRespaldo(sessionId);
            if (estadoActual && typeof estadoActual.version === 'string' && /^[0-9a-f-]{36}$/i.test(estadoActual.version)) {
                conservar.add(`${prefijo}${estadoActual.version}.json`);
            }
        } catch (errorEstado) {
            console.warn(`[CAJ STORAGE PODA] Aviso consultando manifiesto de ${sessionId}: ${errorEstado.message}`);
        }

        const [archivos] = await obtenerBucket().getFiles({ prefix: prefijo });

        const respaldos = archivos
            .filter(archivo => /^[0-9a-f-]{36}\.json$/i.test(archivo.name.split('/').pop()))
            .sort((a, b) => {
                const fechaA = Date.parse(a.metadata?.timeCreated || a.metadata?.updated || 0) || 0;
                const fechaB = Date.parse(b.metadata?.timeCreated || b.metadata?.updated || 0) || 0;
                return fechaB - fechaA;
            });

        for (const archivo of respaldos) {
            if (conservar.size >= maxConservar) {
                break;
            }
            conservar.add(archivo.name);
        }

        const obsoletos = respaldos.filter(archivo => !conservar.has(archivo.name));
        if (obsoletos.length === 0) {
            console.log(
                `[CAJ STORAGE PODA] Sesion ${sessionId}: sin respaldos obsoletos (total: ${respaldos.length}).`
            );
            return { omitido: false, eliminados: 0 };
        }

        console.log(
            `[CAJ STORAGE PODA] Sesion ${sessionId}: ${respaldos.length} archivos encontrados, eliminando ${obsoletos.length} obsoletos (conservados: ${conservar.size})...`
        );

        let eliminados = 0;
        let siguienteAviso = 250;
        const tamanoLote = 25;
        for (let i = 0; i < obsoletos.length; i += tamanoLote) {
            const lote = obsoletos.slice(i, i + tamanoLote);
            const resultados = await Promise.allSettled(
                lote.map(archivo => archivo.delete({ ignoreNotFound: true }))
            );
            eliminados += resultados.filter(r => r.status === 'fulfilled').length;

            if (eliminados >= siguienteAviso && eliminados < obsoletos.length) {
                console.log(
                    `[CAJ STORAGE PODA] Progreso ${sessionId}: ${eliminados}/${obsoletos.length} eliminados...`
                );
                siguienteAviso += 250;
            }
        }

        console.log(
            `[CAJ STORAGE PODA] Sesion ${sessionId}: limpieza completada (${eliminados} respaldos obsoletos eliminados, conservados: ${conservar.size}).`
        );
        return { omitido: false, eliminados };
    } catch (error) {
        console.warn(`[CAJ STORAGE PODA] Error limpiando respaldos de ${sessionId}: ${error.message}`);
        return { omitido: false, eliminados: 0 };
    } finally {
        podasEnCurso.delete(sessionId);
    }
}

async function marcarUltimoRespaldo(sessionId, version, instanciaId, token) {
    validarSesion(sessionId);
    if (!/^[0-9a-f-]{36}$/i.test(version)) throw new Error('Version invalida');
    if (!instanciaId || !token) throw new Error('Propiedad de sesion requerida');
    const refEstado = referenciaManifiesto(sessionId);
    const refLease = db.collection('control_sesiones_whatsapp_caj').doc(sessionId);
    const resultado = await db.runTransaction(async tx => {
        const lease = await tx.get(refLease);
        const estado = await tx.get(refEstado);
        const autorizado = lease.exists && lease.data().instanciaId === instanciaId &&
            lease.data().token === token && Number(lease.data().venceEn) > lease.readTime.toMillis();
        if (!autorizado) throw new Error('Sesion sin exclusividad; respaldo no publicado');
        if (estado.exists && estado.data().revocado === true) throw new Error('Respaldo revocado');
        tx.set(refEstado, { version, revocado: false, actualizadoEn: new Date() }, { merge: true });
    });

    podarRespaldosAntiguos(sessionId, version, 2).catch(error => {
        console.warn(`[CAJ STORAGE PODA] Fallo asincrono en ${sessionId}: ${error.message}`);
    });

    return resultado;
}
async function revocarRespaldos(sessionId) {
    const ref = referenciaManifiesto(sessionId);
    await ref.set({ revocado: true, version: null, actualizadoEn: new Date() }, { merge: true });
}
async function habilitarNuevaVinculacion(sessionId) {
    const ref = referenciaManifiesto(sessionId);
    await ref.set({ revocado: false, version: null, actualizadoEn: new Date() }, { merge: true });
}
module.exports = {
    guardarRespaldo,
    obtenerRespaldo,
    listarRespaldos,
    obtenerEstadoRespaldo,
    marcarUltimoRespaldo,
    revocarRespaldos,
    habilitarNuevaVinculacion
};
