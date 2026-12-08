# Configuração do Firebase

O app continua salvando localmente. Para sincronizar o último capítulo e a posição do áudio entre dispositivos:

1. Crie um projeto no [Firebase Console](https://console.firebase.google.com/).
2. Em **Authentication → Sign-in method**, habilite **Email link (passwordless sign-in)**.
3. Em **Authentication → Settings → Authorized domains**, adicione o domínio onde o app será publicado. Para desenvolvimento, use um servidor local como `python3 -m http.server`.
4. Crie um banco **Cloud Firestore**.
5. Em **Firestore → Rules**, publique estas regras:

   ```text
   rules_version = '2';
   service cloud.firestore {
     match /databases/{database}/documents {
       match /users/{userId}/appData/{documentId} {
         allow read, write: if request.auth != null && request.auth.uid == userId;
       }
     }
   }
   ```

6. Registre um app Web no projeto Firebase e copie os campos `apiKey`, `authDomain`, `projectId` e `appId` para [firebase-config.js](./firebase-config.js).
7. Sirva o site por HTTPS (ou `localhost` durante o desenvolvimento). Clique no ícone de nuvem, informe seu e-mail e abra o link recebido. Em outro dispositivo, use o mesmo e-mail e conta Firebase.

O progresso na nuvem contém apenas o último livro, capítulo, posição do áudio e horário de atualização. O restante das preferências e anotações permanece no armazenamento local. A configuração Web do Firebase é pública por natureza; a segurança dos dados depende das regras do Firestore acima. Nunca use uma chave `service_role` ou credencial administrativa no navegador.
