# Configuração do Firebase

O app salva os dados no dispositivo e, quando conectado, sincroniza pela conta Firebase o capítulo e a posição do áudio, os pontos de leitura, as curtidas e os comentários. As alterações recebidas são atualizadas em tempo real nos dispositivos conectados.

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
7. Sirva o site por HTTPS (ou `localhost` durante o desenvolvimento). Clique no ícone de nuvem, informe seu e-mail e abra o link recebido. Em outro dispositivo, abra o mesmo site e entre com o mesmo e-mail.

Ao entrar pela primeira vez, os dados locais que ainda não existem na nuvem são enviados para sua conta. O Firestore guarda o progresso atual no documento `progress` e os dados de cada capítulo em documentos separados. A configuração Web do Firebase é pública por natureza; a segurança dos dados depende das regras do Firestore acima. Nunca use uma chave `service_role` ou credencial administrativa no navegador.
