'use strict';

// ALUCILEX - RUTAS DE MODELOS JUDICIALES V1
// Modulo independiente. No se conecta automaticamente a server.js.

const express = require('express');
const multer = require('multer');

const biblioteca = require('./biblioteca_modelos_caj');
const { tieneRol } = require('./usuarios_auth_caj');

const router = express.Router();

const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 15 * 1024 * 1024,
        files: 1
    }
});

// Solo usuarios autenticados con perfil CAJ activo.
router.use((req, res, next) => {
    const uid = req.usuarioFirebase?.uid;
    const perfil = req.perfilCAJ;

    if (
        !uid ||
        !perfil ||
        perfil.activo !== true ||
        !(
            tieneRol(perfil, 'coordinador') ||
            tieneRol(perfil, 'asesor')
        )
    ) {
        return res.status(403).json({
            ok: false,
            error: 'Acceso CAJ no autorizado'
        });
    }

    next();
});

function errorInterno(res, error) {
    console.error('[MODELOS CAJ]', error.message);

    return res.status(500).json({
        ok: false,
        error: 'No fue posible completar la operacion'
    });
}

// 1. Modelos disponibles para todos los asesores.
router.get('/', async (req, res) => {
    try {
        const modelos = await biblioteca.listarModelos();

        return res.json({
            ok: true,
            modelos
        });
    } catch (error) {
        return errorInterno(res, error);
    }
});

// 2. Modelos pendientes de clasificacion humana.
router.get('/pendientes', async (req, res) => {
    try {
        const modelos = await biblioteca.listarPendientes();

        return res.json({
            ok: true,
            modelos
        });
    } catch (error) {
        return errorInterno(res, error);
    }
});

// 3. Subir un modelo PDF o DOCX.
router.post('/', (req, res, next) => {
    upload.single('archivo')(req, res, error => {
        if (error) {
            return res.status(
                error.code === 'LIMIT_FILE_SIZE' ? 413 : 400
            ).json({
                ok: false,
                error: 'Archivo invalido o superior a 15 MB'
            });
        }

        next();
    });
}, async (req, res) => {
    if (!req.file) {
        return res.status(400).json({
            ok: false,
            error: 'Seleccione un archivo PDF o DOCX'
        });
    }

    try {
        const modelo = await biblioteca.guardarModelo({
            uid: req.usuarioFirebase.uid,
            nombreArchivo: req.file.originalname,
            buffer: req.file.buffer
        });

        return res.status(201).json({
            ok: true,
            modelo
        });
    } catch (error) {
        console.error('[MODELOS CAJ]', error.message);

        return res.status(400).json({
            ok: false,
            error: 'No se pudo admitir el documento'
        });
    }
});

// 4. El usuario confirma la clasificacion.
router.patch('/:id/clasificar', async (req, res) => {
    try {
        const modelo = await biblioteca.clasificarModelo({
            uid: req.usuarioFirebase.uid,
            id: req.params.id,
            tipo: req.body?.tipo,
            titulo: req.body?.titulo
        });

        return res.json({
            ok: true,
            modelo
        });
    } catch (error) {
        console.error('[MODELOS CAJ]', error.message);

        return res.status(400).json({
            ok: false,
            error: 'No se pudo clasificar el modelo'
        });
    }
});

// 5. Descargar una copia del modelo original.
router.get('/:id/archivo', async (req, res) => {
    try {
        const documento = await biblioteca.descargarOriginal(
            req.params.id
        );

        res.set('Cache-Control', 'private, no-store');
        res.type(documento.mimeType);
        res.attachment(documento.nombre);

       return res.send(documento.buffer);
    } catch (error) {
        console.error('[MODELOS CAJ]', error.message);

        return res.status(404).json({
            ok: false,
            error: 'Modelo no disponible'
        });
    }
});

// 6. Eliminar un modelo de la biblioteca.
router.delete('/:id', async (req, res) => {
    try {
        const esCoordinador = tieneRol(req.perfilCAJ, 'coordinador');
        const eliminado = await biblioteca.eliminarModelo({
            uid: req.usuarioFirebase.uid,
            id: req.params.id,
            esCoordinador
        });

        return res.json({
            ok: true,
            eliminado
        });
    } catch (error) {
        console.error('[MODELOS CAJ]', error.message);

        let status = 400;
        if (error.message === 'Modelo no encontrado') {
            status = 404;
        } else if (error.message.includes('Solo un coordinador')) {
            status = 403;
        }

        return res.status(status).json({
            ok: false,
            error: error.message || 'No se pudo eliminar el modelo'
        });
    }
});

module.exports = router;