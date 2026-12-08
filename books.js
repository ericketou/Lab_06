/**
 * Catálogo de livros, capas, capítulos (.txt) e áudios (.mp3 / .m4a / .m4b).
 * Para testar localmente lendo os arquivos .txt, abra a pasta com um servidor
 * (ex.: `python3 -m http.server` ou Live Server) ou publique no seu site.
 */

const BOOKS_CATALOG = [
  {
    id: "manual-do-roteiro",
    title: "Manual do Roteiro",
    subtitle: "O paradigma da estrutura dramática",
    authorName: "Syd Field",
    authorHandle: "@sydfield",
    authorInitials: "SF",
    cover: "livros/manual-do-roteiro/capa.svg",
    chapters: [
      {
        id: "cap-1",
        number: 1,
        title: "Capítulo 1 — O que é um roteiro?",
        description: "Paradigma da estrutura dramática, Atos I, II e III e pontos de virada.",
        textFile: "livros/manual-do-roteiro/textos/cap1.txt",
        audioFile: "livros/manual-do-roteiro/audios/cap1.m4b",
      },
      
      {
        id: "cap-5",
        number: 5,
        title: "Capítulo 5 — CRIAÇÃO DE UM PERSONAGEM",
        description: "Paradigma da estrutura dramática, Atos I, II e III e pontos de virada.",
        textFile: "livros/manual-do-roteiro/textos/cap5.txt",
        audioFile: "livros/manual-do-roteiro/audios/cap5.m4b",
      },

    ],
  },
];
