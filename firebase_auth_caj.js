
'use strict';

import { initializeApp, getApps } from 'https://www.gstatic.com/firebasejs/12.10.0/firebase-app.js';
import {
    getAuth,
    signInWithEmailAndPassword,
    signOut,
    sendPasswordResetEmail,
    onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/12.10.0/firebase-auth.js';

const firebaseConfig = {
    apiKey: "AIzaSyCLWUUEaeywyPJWZR5y26RdsmtlRZDbZNw",
    authDomain: "alucinet-lex.firebaseapp.com",
    projectId: "alucinet-lex",
    storageBucket: "alucinet-lex.firebasestorage.app",
    messagingSenderId: "391160345338",
    appId: "1:391160345338:web:a9de04dee8a9995f84cf43"
};

const GOOGLE_DRIVE_CLIENT_ID = "391160345338-su3erb1movjd9otln9m7makccrlcpumr.apps.googleusercontent.com";
const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const GIS_SCRIPT_URL = "https://accounts.google.com/gsi/client";

const app = getApps().find((instancia) => instancia.name === '[DEFAULT]')
    || initializeApp(firebaseConfig);

const auth = getAuth(app);

let promesaCargaGIS = null;
let cacheTokenGoogleDrive = {
    token: '',
    expiraEn: 0,
    correo: ''
};

function cargarGoogleIdentityServices() {
    if (typeof window === 'undefined') {
        return Promise.reject(new Error('Google Identity Services solo está disponible en el navegador.'));
    }

    if (window.google && window.google.accounts && window.google.accounts.oauth2) {
        return Promise.resolve(window.google.accounts.oauth2);
    }

    if (promesaCargaGIS) {
        return promesaCargaGIS;
    }

    promesaCargaGIS = new Promise((resolve, reject) => {
        const scriptExistente = document.querySelector(`script[src="${GIS_SCRIPT_URL}"]`);
        if (scriptExistente) {
            scriptExistente.addEventListener('load', () => {
                if (window.google && window.google.accounts && window.google.accounts.oauth2) {
                    resolve(window.google.accounts.oauth2);
                } else {
                    promesaCargaGIS = null;
                    reject(new Error('No se pudo inicializar Google Identity Services.'));
                }
            }, { once: true });
            scriptExistente.addEventListener('error', () => {
                promesaCargaGIS = null;
                reject(new Error('No se pudo cargar Google Identity Services.'));
            }, { once: true });
            return;
        }

        const script = document.createElement('script');
        script.src = GIS_SCRIPT_URL;
        script.async = true;
        script.defer = true;
        script.onload = () => {
            if (window.google && window.google.accounts && window.google.accounts.oauth2) {
                resolve(window.google.accounts.oauth2);
            } else {
                promesaCargaGIS = null;
                reject(new Error('No se pudo inicializar Google Identity Services.'));
            }
        };
        script.onerror = () => {
            promesaCargaGIS = null;
            reject(new Error('No se pudo cargar Google Identity Services.'));
        };
        document.head.appendChild(script);
    });

    return promesaCargaGIS;
}

if (typeof document !== 'undefined') {
    cargarGoogleIdentityServices().catch(() => {});
}

async function obtenerCorreoCuentaDrive(accessToken) {
    try {
        const respuesta = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', {
            headers: {
                Authorization: `Bearer ${accessToken}`
            }
        });
        if (!respuesta.ok) {
            return String(auth.currentUser?.email || '').trim();
        }
        const datos = await respuesta.json();
        return String(datos?.user?.emailAddress || auth.currentUser?.email || '').trim();
    } catch {
        return String(auth.currentUser?.email || '').trim();
    }
}

export async function obtenerTokenGoogleDrivePersonal(forzarSelector = false) {
    const ahora = Date.now();
    if (!forzarSelector && cacheTokenGoogleDrive.token && cacheTokenGoogleDrive.expiraEn > ahora + 60000) {
        return {
            token: cacheTokenGoogleDrive.token,
            correo: cacheTokenGoogleDrive.correo
        };
    }

    const oauth2 = (typeof window !== 'undefined' && window.google && window.google.accounts && window.google.accounts.oauth2)
        ? window.google.accounts.oauth2
        : await cargarGoogleIdentityServices();

    const respuestaToken = await new Promise((resolve, reject) => {
        const clienteToken = oauth2.initTokenClient({
            client_id: GOOGLE_DRIVE_CLIENT_ID,
            scope: GOOGLE_DRIVE_SCOPE,
            callback: (respuesta) => {
                if (!respuesta || respuesta.error) {
                    const detalle = respuesta && (respuesta.error_description || respuesta.error)
                        ? String(respuesta.error_description || respuesta.error)
                        : 'Google rechazó la autorización de Drive.';
                    reject(new Error(detalle));
                    return;
                }
                resolve(respuesta);
            },
            error_callback: (err) => {
                const tipo = err && err.type ? String(err.type) : 'error_popup';
                if (tipo === 'popup_closed') {
                    reject(new Error('Se cerró la ventana de autorización de Google Drive antes de completar el permiso.'));
                    return;
                }
                if (tipo === 'popup_failed_to_open') {
                    reject(new Error('El navegador bloqueó la ventana emergente de Google Drive. Habilite ventanas emergentes para este sitio.'));
                    return;
                }
                reject(new Error(`Error al abrir autorización de Google Drive (${tipo}).`));
            }
        });

        clienteToken.requestAccessToken({
            prompt: forzarSelector ? 'select_account consent' : 'select_account'
        });
    });

    const accessToken = String(respuestaToken.access_token || '').trim();
    if (!accessToken) {
        throw new Error('Google no entregó permiso de acceso a Google Drive.');
    }

    const segundosVigencia = Number(respuestaToken.expires_in) || 3000;
    const correoGoogle = await obtenerCorreoCuentaDrive(accessToken);

    cacheTokenGoogleDrive = {
        token: accessToken,
        expiraEn: Date.now() + (Math.max(300, segundosVigencia - 60) * 1000),
        correo: correoGoogle
    };

    return {
        token: accessToken,
        correo: correoGoogle
    };
}

export async function iniciarSesionFirebase(correo, contrasena) {
    const credencial = await signInWithEmailAndPassword(
        auth,
        correo,
        contrasena
    );

    return {
        uid: credencial.user.uid,
        email: credencial.user.email,
        token: await credencial.user.getIdToken()
    };
}

export async function obtenerTokenFirebase() {
    const usuario = auth.currentUser;

    if (!usuario) {
        return null;
    }

    return usuario.getIdToken();
}

export async function cerrarSesionFirebase() {
    await signOut(auth);
}

export function observarSesionFirebase(callback) {
    return onAuthStateChanged(auth, callback);
}

// Invitaciones CAJ: Firebase envia el correo de establecimiento de contrasena.
export async function enviarCorreoActivacionAsesorCAJ(correo) {
    if (!auth.currentUser) throw new Error('Debe iniciar sesion el coordinador');
    await sendPasswordResetEmail(auth, correo);
}