
'use strict';

import { initializeApp, getApps } from 'https://www.gstatic.com/firebasejs/12.10.0/firebase-app.js';
import {
    getAuth,
    GoogleAuthProvider,
    signInWithPopup,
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

const app = getApps().find((instancia) => instancia.name === '[DEFAULT]')
    || initializeApp(firebaseConfig);

const auth = getAuth(app);

const appDrive = getApps().find((instancia) => instancia.name === 'drive-oauth')
    || initializeApp(firebaseConfig, 'drive-oauth');

const authDrive = getAuth(appDrive);

let cacheTokenGoogleDrive = {
    token: '',
    expiraEn: 0,
    correo: ''
};

export async function obtenerTokenGoogleDrivePersonal(forzarSelector = false) {
    const ahora = Date.now();
    if (!forzarSelector && cacheTokenGoogleDrive.token && cacheTokenGoogleDrive.expiraEn > ahora + 60000) {
        return {
            token: cacheTokenGoogleDrive.token,
            correo: cacheTokenGoogleDrive.correo
        };
    }

    const proveedor = new GoogleAuthProvider();
    proveedor.addScope('https://www.googleapis.com/auth/drive.file');
    proveedor.setCustomParameters({
        prompt: 'select_account'
    });

    const resultado = await signInWithPopup(authDrive, proveedor);
    const credencialGoogle = GoogleAuthProvider.credentialFromResult(resultado);
    const accessToken = credencialGoogle && credencialGoogle.accessToken
        ? String(credencialGoogle.accessToken).trim()
        : '';

    if (!accessToken) {
        throw new Error('Google no entregó permiso de acceso a Google Drive.');
    }

    const correoGoogle = String(resultado.user?.email || '').trim();
    cacheTokenGoogleDrive = {
        token: accessToken,
        expiraEn: ahora + (50 * 60 * 1000),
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