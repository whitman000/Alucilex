'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { adquirir, renovar, liberar, obtenerBloqueo, tieneControl, obtenerInstanciaId, obtenerToken } = require('./control_exclusividad_caj');
const { empaquetar, restaurar } = require('./respaldo_sesiones_caj');
const {
    guardarRespaldo, obtenerRespaldo, obtenerEstadoRespaldo,
    marcarUltimoRespaldo, revocarRespaldos, habilitarNuevaVinculacion
} = require('./storage_sesiones_caj');
const sesiones = new Map();
const INTERVALO_MS = 20000;
const MAX_SIN_CONFIRMACION_MS = 60000;
const respaldosEnCurso = new Set();
function habilitado() { return process.env.ALUCILEX_WHATSAPP_PERSISTENCIA === '1'; }
function clave() {
    const hex = process.env.ALUCILEX_SESIONES_KEY;
    if (!/^[a-fA-F0-9]{64}$/.test(hex || '')) throw new Error('ALUCILEX_SESIONES_KEY invalida');
    return Buffer.from(hex, 'hex');
}
function hashArchivos(folder) {
    const resultado = [];
    const visitar = (dir, prefijo) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name))) {
            if (e.isSymbolicLink()) throw new Error('Enlace simbolico no permitido');
            const relativo = prefijo ? `${prefijo}/${e.name}` : e.name;
            const ruta = path.join(dir, e.name);
            if (e.isDirectory()) visitar(ruta, relativo);
            else if (e.isFile()) resultado.push([relativo, crypto.createHash('sha256').update(fs.readFileSync(ruta)).digest('hex')]);
            else throw new Error('Tipo de archivo no valido');
            if (resultado.length > 20000) throw new Error('Exceso de archivos');
        }
    };
    visitar(folder, '');
    return JSON.stringify(resultado);
}
async function renovarConReintentos(sessionId, intentos = 3, esperaMs = 4000) {
    let ultimoError = null;

    for (let intento = 1; intento <= intentos; intento++) {
        try {
            return await renovar(sessionId);
        } catch (error) {
            ultimoError = error;

            if (intento < intentos) {
                console.warn(
                    `[CAJ LEASE] Renovacion fallida (${intento}/${intentos}) para ${sessionId}: ${error.message}; reintentando`
                );
                await new Promise(resolve => setTimeout(resolve, esperaMs));
            }
        }
    }

    throw ultimoError;
}
async function iniciar(sessionId, folder, detener) {
    if (!habilitado()) return true;
    if (sesiones.has(sessionId)) return tieneControl(sessionId);
    if (!await adquirir(sessionId)) {
        try {
            const bloqueo = await obtenerBloqueo(sessionId);
            if (bloqueo) {
                console.warn(
                    `[CAJ LEASE] Bloqueo activo para ${sessionId}: instancia ${bloqueo.instanciaId || 'desconocida'}, expira en ${Math.ceil(bloqueo.restanteMs / 1000)}s`
                );
            } else {
                console.warn(`[CAJ LEASE] Sesion ${sessionId} sin exclusividad disponible`);
            }
        } catch (error) {
            console.warn(`[CAJ LEASE] No se pudo consultar el bloqueo de ${sessionId}: ${error.message}`);
        }
        return false;
    }
    const estado = {
        perdido: false,
        ocupado: false,
        temporizador: null,
        vigilancia: null,
        ultimaConfirmacion: Date.now(),
        detener
    };
    sesiones.set(sessionId, estado);
    try {
        const manifiesto = await obtenerEstadoRespaldo(sessionId);
        const rutaCreds = path.join(folder, 'creds.json');

        if (!fs.existsSync(rutaCreds)) {
            if (!manifiesto || !manifiesto.version) {
                console.log(`[CAJ RESPALDO] Restauracion omitida para ${sessionId}: sin respaldo publicado`);
            } else if (manifiesto.revocado === true) {
                console.log(`[CAJ RESPALDO] Restauracion omitida para ${sessionId}: respaldo revocado`);
            } else {
                let etiquetasLocales = null;

                if (fs.existsSync(folder)) {
                    const rutaEtiquetas = path.join(folder, 'etiquetas.json');
                    try {
                        if (fs.existsSync(rutaEtiquetas)) {
                            etiquetasLocales = fs.readFileSync(rutaEtiquetas);
                        }
                    } catch (error) {
                        console.warn(`[CAJ RESPALDO] No se pudo conservar etiquetas locales de ${sessionId}: ${error.message}`);
                    }

                    console.warn(`[CAJ RESPALDO] Carpeta de sesion incompleta sin creds.json; limpiando ${folder}`);
                    fs.rmSync(folder, { recursive: true, force: true });
                }

                console.log(`[CAJ RESPALDO] Descargando respaldo ${manifiesto.version} para ${sessionId}`);
                const paquete = await obtenerRespaldo(sessionId, manifiesto.version);
                console.log(`[CAJ RESPALDO] Restaurando sesion ${sessionId} desde respaldo`);
                restaurar(paquete, folder, clave());

                if (etiquetasLocales) {
                    try {
                        fs.mkdirSync(folder, { recursive: true });
                        fs.writeFileSync(path.join(folder, 'etiquetas.json'), etiquetasLocales);
                    } catch (error) {
                        console.warn(`[CAJ RESPALDO] No se pudieron recolocar etiquetas locales de ${sessionId}: ${error.message}`);
                    }
                }
            }
        } else {
            console.log(`[CAJ RESPALDO] Sesion ${sessionId} con credenciales locales; sin restauracion`);
        }

        if (!await renovarConReintentos(sessionId)) {
            throw new Error('Lease vencido durante la restauracion');
        }

        estado.ultimaConfirmacion = Date.now();

        estado.vigilancia = setInterval(() => {
            if (
                !estado.perdido &&
                Date.now() - estado.ultimaConfirmacion >=
                    MAX_SIN_CONFIRMACION_MS
            ) {
                estado.perdido = true;
                clearInterval(estado.temporizador);
                clearInterval(estado.vigilancia);

                Promise.resolve(detener(
                    new Error('Firestore sin confirmacion; conexion detenida')
                )).catch(error => {
                    console.error('[CAJ LEASE]', error.message);
                });
            }
        }, 5000);

        estado.temporizador = setInterval(async () => {
            if (estado.ocupado || estado.perdido) return;
            estado.ocupado = true;
            try {
                if (!await renovarConReintentos(sessionId)) throw new Error('Lease perdido o vencido');
                if (!estado.perdido) {
                    estado.ultimaConfirmacion = Date.now();
                }
            } catch (e) {
                estado.perdido = true;
                clearInterval(estado.temporizador);
                clearInterval(estado.vigilancia);
                try { await detener(e); } catch (error) { console.error('[CAJ LEASE] Detencion fallida:', error.message); }
            } finally { estado.ocupado = false; }
        }, INTERVALO_MS);
        return true;
    } catch (error) {
        estado.perdido = true;
        clearInterval(estado.temporizador);
        clearInterval(estado.vigilancia);
        sesiones.delete(sessionId);
        await liberar(sessionId).catch(() => {});
        throw error;
    }
}
function autorizado(sessionId) {
    if (!habilitado()) return true;

    const estado = sesiones.get(sessionId);

    return Boolean(
        estado &&
        !estado.perdido &&
        tieneControl(sessionId) &&
        Date.now() - estado.ultimaConfirmacion <
            MAX_SIN_CONFIRMACION_MS
    );
}
async function detener(sessionId) {
    if (!habilitado()) return;
    const estado = sesiones.get(sessionId);
    if (!estado) return;
    estado.perdido = true;
    clearInterval(estado.temporizador);
    clearInterval(estado.vigilancia);
    sesiones.delete(sessionId);
    await liberar(sessionId);
}

async function respaldar(sessionId, folder) {
    if (!habilitado() || !autorizado(sessionId)) return false;
    if (respaldosEnCurso.has(sessionId)) return false;

    respaldosEnCurso.add(sessionId);

    try {
        const firmaAntes = hashArchivos(folder);

        await new Promise(resolve => setTimeout(resolve, 400));

        if (firmaAntes !== hashArchivos(folder)) {
            throw new Error('Archivos activos; respaldo aplazado');
        }

        const paquete = empaquetar(folder, clave());

        if (firmaAntes !== hashArchivos(folder)) {
            throw new Error('Archivos modificados durante empaquetado');
        }

        if (!autorizado(sessionId) || !await renovar(sessionId)) {
            throw new Error('Exclusividad perdida antes del respaldo');
        }

        const resultado = await guardarRespaldo(sessionId, paquete);

        if (firmaAntes !== hashArchivos(folder)) {
            throw new Error('Archivos modificados durante subida');
        }

        if (!autorizado(sessionId) || !await renovar(sessionId)) {
            throw new Error('Exclusividad perdida durante subida');
        }

        await marcarUltimoRespaldo(
            sessionId,
            resultado.version,
            obtenerInstanciaId(),
            obtenerToken(sessionId)
        );

        return true;

    } finally {
        respaldosEnCurso.delete(sessionId);
    }
}
async function revocar(sessionId) { if (habilitado()) await revocarRespaldos(sessionId); }
async function nuevaVinculacion(sessionId) { if (habilitado()) await habilitarNuevaVinculacion(sessionId); }
module.exports = { habilitado, iniciar, autorizado, detener, respaldar, revocar, nuevaVinculacion };
