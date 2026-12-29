require('dotenv').config();

const { EventEmitter } = require('events');
if (EventEmitter.defaultMaxListeners < 25) {
    EventEmitter.defaultMaxListeners = 25;
}

const Sentry = require('@sentry/node');

function sanitizarTexto(valor) {
    if (typeof valor !== 'string') return valor;
    return valor
        .replace(/\b\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]\b/g, '[RUT]')
        .replace(/\b\d{6,16}@(?:s\.whatsapp\.net|lid|g\.us|c\.us)\b/gi, '[WA_ID]')
        .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[EMAIL]')
        .replace(/(?:\+?\d[\d\s-]{7,14}\d)/g, '[TELEFONO]');
}

function sanitizarUrl(url) {
    if (typeof url !== 'string') return url;
    const sinQuery = url.split('?')[0];
    const sinIdsCaj = sinQuery.replace(/(\/api\/caj\/[^/]+\/)([^/]+)/gi, '$1[ID]');
    return sanitizarTexto(sinIdsCaj);
}

if (process.env.SENTRY_DSN) {
    Sentry.init({
        dsn: process.env.SENTRY_DSN,

        environment: process.env.SENTRY_ENVIRONMENT || 'production',

        dataCollection: {
            userInfo: false,
            cookies: false,
            httpHeaders: false,
            httpBodies: [],
            urlQueryParams: false,
            graphQL: {
                document: false,
                variables: false
            },
            genAI: {
                inputs: false,
                outputs: false
            },
            mcp: {
                inputs: false,
                outputs: false
            },
            databaseQueryData: false,
            queues: false,
            stackFrameVariables: false
        },

        beforeBreadcrumb(breadcrumb) {
            if (!breadcrumb) return null;
            if (breadcrumb.category === 'console') return null;

            if (typeof breadcrumb.message === 'string') {
                breadcrumb.message = sanitizarTexto(breadcrumb.message);
            }

            if (breadcrumb.data && typeof breadcrumb.data.url === 'string') {
                breadcrumb.data.url = sanitizarUrl(breadcrumb.data.url);
            }

            return breadcrumb;
        },

        beforeSend(event) {
            if (!event) return null;

            delete event.user;

            if (typeof event.message === 'string') {
                event.message = sanitizarTexto(event.message);
            }

            if (event.exception && Array.isArray(event.exception.values)) {
                event.exception.values.forEach((excepcion) => {
                    if (excepcion && typeof excepcion.value === 'string') {
                        excepcion.value = sanitizarTexto(excepcion.value);
                    }
                });
            }

            if (event.request) {
                if (typeof event.request.url === 'string') {
                    event.request.url = sanitizarUrl(event.request.url);
                }
                delete event.request.headers;
                delete event.request.cookies;
                delete event.request.data;
                delete event.request.query_string;
            }

            if (Array.isArray(event.breadcrumbs)) {
                event.breadcrumbs = event.breadcrumbs
                    .filter((crumb) => crumb && crumb.category !== 'console')
                    .map((crumb) => {
                        if (typeof crumb.message === 'string') {
                            crumb.message = sanitizarTexto(crumb.message);
                        }
                        if (crumb.data && typeof crumb.data.url === 'string') {
                            crumb.data.url = sanitizarUrl(crumb.data.url);
                        }
                        return crumb;
                    });
            }

            return event;
        }
    });

    console.log('[SENTRY] Monitoreo de errores inicializado');
} else {
    console.log('[SENTRY] DSN no configurada; monitoreo desactivado');
}