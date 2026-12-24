
'use strict';

const axios = require('axios');

const URL_TRANSCRIPCION =
    'https://openrouter.ai/api/v1/chat/completions';

const MODELO_AUDIO_ENV = String(
    process.env.MODELO_TRANSCRIPCION_CAJ || ''
).trim();

const MODELO_OBSOLETO =
    !MODELO_AUDIO_ENV ||
    MODELO_AUDIO_ENV.includes('whisper') ||
    MODELO_AUDIO_ENV.includes('gemini-2.0') ||
    MODELO_AUDIO_ENV.includes('gemini-2.5');

const MODELO_AUDIO_PRINCIPAL = MODELO_OBSOLETO
    ? 'google/gemini-4-hydrogen'
    : MODELO_AUDIO_ENV;

const MODELO_AUDIO_RESPALDO = 'google/gemini-4-neon';

const MAX_AUDIO_BYTES = 15 * 1024 * 1024;

function extraerTextoRespuestaOpenRouter(data) {
    const contenido = data?.choices?.[0]?.message?.content;

    if (typeof contenido === 'string') {
        return contenido.trim();
    }

    if (Array.isArray(contenido)) {
        return contenido
            .map(parte => (typeof parte?.text === 'string' ? parte.text : ''))
            .join('\n')
            .trim();
    }

    return '';
}

async function solicitarTranscripcionModelo(apiKey, modelo, audioBase64, formato) {
    const respuesta = await axios.post(
        URL_TRANSCRIPCION,
        {
            model: modelo,
            temperature: 0,
            messages: [
                {
                    role: 'user',
                    content: [
                        {
                            type: 'text',
                            text: 'Transcribe literalmente en español el siguiente audio enviado por un usuario de asistencia jurídica. Devuelve únicamente la transcripción exacta, sin saludos, sin explicaciones ni encabezados.'
                        },
                        {
                            type: 'input_audio',
                            input_audio: {
                                data: audioBase64,
                                format: formato
                            }
                        }
                    ]
                }
            ]
        },
        {
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                'HTTP-Referer':
                    process.env.RENDER_EXTERNAL_URL ||
                    'https://alucilex.onrender.com',
                'X-Title': 'Alucilex CAJ'
            },
            timeout: 120000,
            maxBodyLength: 25 * 1024 * 1024
        }
    );

    return extraerTextoRespuestaOpenRouter(respuesta.data);
}

async function transcribirAudioCAJ(audioBuffer, formato = 'ogg') {
    const apiKey = process.env.OPENROUTER_API_KEY;

    if (!apiKey) {
        throw new Error('OPENROUTER_API_KEY no configurada');
    }

    if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
        throw new Error('El audio recibido esta vacio');
    }

    if (audioBuffer.length > MAX_AUDIO_BYTES) {
        throw new Error('El audio supera el limite de 15 MB');
    }

    const formatosPermitidos = [
        'ogg', 'mp3', 'wav', 'm4a',
        'webm', 'flac', 'aac'
    ];

    if (!formatosPermitidos.includes(formato)) {
        throw new Error(`Formato no permitido: ${formato}`);
    }

    console.log(
        `[CAJ AUDIO] Iniciando transcripcion (${MODELO_AUDIO_PRINCIPAL}, ${formato}): ${audioBuffer.length} bytes`
    );

    const audioBase64 = audioBuffer.toString('base64');
    let texto = '';

    try {
        texto = await solicitarTranscripcionModelo(
            apiKey,
            MODELO_AUDIO_PRINCIPAL,
            audioBase64,
            formato
        );
    } catch (errorPrincipal) {
        console.warn(
            `[CAJ AUDIO] Fallo modelo principal (${MODELO_AUDIO_PRINCIPAL}), reintentando con ${MODELO_AUDIO_RESPALDO}:`,
            errorPrincipal.response?.data?.error?.message || errorPrincipal.message
        );
        texto = await solicitarTranscripcionModelo(
            apiKey,
            MODELO_AUDIO_RESPALDO,
            audioBase64,
            formato
        );
    }

    if (!texto) {
        throw new Error('El servicio devolvio una transcripcion vacia');
    }

    console.log('[CAJ AUDIO] Transcripcion completada');

    return texto;
}

module.exports = {
    transcribirAudioCAJ
};
