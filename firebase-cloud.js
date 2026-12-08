(function () {
  "use strict";

  const config = window.FIREBASE_CONFIG;
  const requiredConfig = ["apiKey", "authDomain", "projectId", "appId"];
  const hasConfig = config && requiredConfig.every((key) => typeof config[key] === "string" && config[key].trim());

  if (!hasConfig) {
    window.FirebaseCloud = { configured: false, error: null, currentUser: null };
    return;
  }

  if (!window.firebase) {
    window.FirebaseCloud = {
      configured: false,
      error: "Não foi possível carregar o SDK Firebase. Verifique a conexão.",
      currentUser: null,
    };
    return;
  }

  try {
    const app = window.firebase.apps.length
      ? window.firebase.app()
      : window.firebase.initializeApp(config);
    const auth = app.auth();
    const firestore = app.firestore();
    const emailStorageKey = "audiobook_firebase_signin_email";
    const listeners = new Set();
    let currentUser = null;

    const persistenceReady = auth.setPersistence(window.firebase.auth.Auth.Persistence.LOCAL);
    const getAppDataCollection = () =>
      firestore.collection("users").doc(auth.currentUser.uid).collection("appData");

    function readAppData(snapshot) {
      const data = { progress: null, chapters: [] };
      for (const document of snapshot.docs) {
        const value = document.data();
        if (document.id === "progress") {
          data.progress = value;
        } else if (document.id.startsWith("chapter_")) {
          data.chapters.push(value);
        }
      }
      return data;
    }

    auth.onAuthStateChanged((user) => {
      currentUser = user;
      for (const listener of listeners) listener(user);
    });

    window.FirebaseCloud = {
      configured: true,
      error: null,
      get currentUser() {
        return currentUser;
      },
      onAuthStateChanged(listener) {
        listeners.add(listener);
        if (currentUser) listener(currentUser);
        return () => listeners.delete(listener);
      },
      isEmailSignInLink() {
        return auth.isSignInWithEmailLink(window.location.href);
      },
      getPendingEmail() {
        return window.localStorage.getItem(emailStorageKey) || "";
      },
      async sendEmailSignInLink(email) {
        await persistenceReady;
        const returnUrl = `${window.location.origin}${window.location.pathname}`;
        await auth.sendSignInLinkToEmail(email, {
          url: returnUrl,
          handleCodeInApp: true,
        });
        window.localStorage.setItem(emailStorageKey, email);
      },
      async completeEmailSignIn(email) {
        await persistenceReady;
        const result = await auth.signInWithEmailLink(email, window.location.href);
        window.localStorage.removeItem(emailStorageKey);
        window.history.replaceState({}, document.title, window.location.pathname);
        return result;
      },
      async loadProgress() {
        await persistenceReady;
        if (!auth.currentUser) throw new Error("É necessário entrar para carregar o progresso.");
        const snapshot = await firestore
          .collection("users")
          .doc(auth.currentUser.uid)
          .collection("appData")
          .doc("progress")
          .get();
        if (!snapshot.exists) return null;

        const data = snapshot.data();
        if (
          !data ||
          typeof data.bookId !== "string" ||
          typeof data.chapterId !== "string" ||
          !Number.isFinite(data.audioTime) ||
          !Number.isFinite(data.updatedAt)
        ) {
          throw new Error("O progresso salvo no Firebase está em formato inválido.");
        }
        return data;
      },
      async loadData() {
        await persistenceReady;
        if (!auth.currentUser) throw new Error("É necessário entrar para carregar os dados.");
        const snapshot = await getAppDataCollection().get();
        return readAppData(snapshot);
      },
      watchData(listener, onError) {
        if (!auth.currentUser) throw new Error("É necessário entrar para acompanhar os dados.");
        return getAppDataCollection().onSnapshot(
          (snapshot) => listener(readAppData(snapshot)),
          onError
        );
      },
      async saveProgress(progress) {
        await persistenceReady;
        if (!auth.currentUser) throw new Error("É necessário entrar para salvar o progresso.");
        await getAppDataCollection().doc("progress").set({
          bookId: progress.bookId,
          chapterId: progress.chapterId,
          audioTime: Math.max(0, progress.audioTime),
          updatedAt: progress.updatedAt || Date.now(),
        });
      },
      async saveChapter(chapter) {
        await persistenceReady;
        if (!auth.currentUser) throw new Error("É necessário entrar para salvar as anotações.");
        const documentId = `chapter_${chapter.bookId}_${chapter.chapterId}`;
        await getAppDataCollection().doc(documentId).set({
          ...chapter,
          audioTime: Math.max(0, chapter.audioTime || 0),
          updatedAt: chapter.updatedAt || Date.now(),
        });
      },
      async signOut() {
        await auth.signOut();
      },
    };
  } catch (error) {
    console.error("Não foi possível inicializar o Firebase.", error);
    window.FirebaseCloud = {
      configured: false,
      error: "Falha ao inicializar o Firebase. Confira a configuração.",
      currentUser: null,
    };
  }
})();
