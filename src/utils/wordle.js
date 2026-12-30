export const WORDLE_WORDS = [
  { word: 'CHIEN', hints: ['Animal domestique souvent appelé le meilleur ami de l’humain.', 'Il aboie et aime les promenades.', 'Première lettre : C'] },
  { word: 'MAISON', hints: ['Lieu où l’on habite.', 'Elle a souvent un toit, des pièces et une porte.', 'Première lettre : M'] },
  { word: 'SOLEIL', hints: ['Étoile qui éclaire la Terre le jour.', 'Il se lève à l’est et se couche à l’ouest.', 'Première lettre : S'] },
  { word: 'FLEUR', hints: ['Partie colorée de certaines plantes.', 'On en offre souvent en bouquet.', 'Première lettre : F'] },
  { word: 'PLUIE', hints: ['Phénomène météo qui mouille les rues.', 'Elle tombe des nuages.', 'Première lettre : P'] },
  { word: 'ARBRE', hints: ['Grande plante avec un tronc.', 'Il peut porter des feuilles ou des fruits.', 'Première lettre : A'] },
  { word: 'OCEAN', hints: ['Immense étendue d’eau salée.', 'L’Atlantique et le Pacifique en sont deux exemples.', 'Première lettre : O'] },
  { word: 'MONDE', hints: ['La Terre et tout ce qui s’y trouve.', 'On peut faire le tour de la planète.', 'Première lettre : M'] },
  { word: 'BAGUE', hints: ['Bijou que l’on porte souvent au doigt.', 'Elle peut être en or et sert parfois aux fiançailles.', 'Première lettre : B'] },
  { word: 'LIVRE', hints: ['Objet que l’on lit.', 'Il contient des pages, une couverture et souvent une histoire.', 'Première lettre : L'] },
  { word: 'TABLE', hints: ['Meuble présent dans beaucoup de salles à manger.', 'On y pose les assiettes pendant le repas.', 'Première lettre : T'] },
  { word: 'CHAISE', hints: ['Meuble sur lequel on s’assoit.', 'Elle a généralement quatre pieds et un dossier.', 'Première lettre : C'] },
  { word: 'PORTE', hints: ['Panneau qui ferme une entrée.', 'On la tourne ou on la pousse pour entrer dans une pièce.', 'Première lettre : P'] },
  { word: 'FENETRE', hints: ['Ouverture dans un mur qui laisse entrer la lumière.', 'Elle peut avoir des vitres et des volets.', 'Première lettre : F'] },
  { word: 'NUAGE', hints: ['Masse visible dans le ciel.', 'Il peut être blanc, gris et parfois apporter la pluie.', 'Première lettre : N'] },
  { word: 'ETOILE', hints: ['Astres lumineux visibles dans le ciel nocturne.', 'Le Soleil en est une.', 'Première lettre : E'] },
  { word: 'LUNE', hints: ['Satellite naturel de la Terre.', 'On la voit changer de forme au fil du mois.', 'Première lettre : L'] },
  { word: 'FROID', hints: ['Sensation quand la température est basse.', 'C’est le contraire de la chaleur.', 'Première lettre : F'] },
  { word: 'CHAUD', hints: ['Sensation quand la température est élevée.', 'C’est le contraire du froid.', 'Première lettre : C'] },
  { word: 'VILLE', hints: ['Zone urbaine où vivent beaucoup d’habitants.', 'Elle possède souvent des rues, des magasins et des immeubles.', 'Première lettre : V'] },
  { word: 'PAIX', hints: ['Situation sans guerre ni conflit.', 'On la souhaite dans le monde entier.', 'Première lettre : P'] },
  { word: 'AMOUR', hints: ['Sentiment fort d’affection.', 'Il est souvent associé au cœur et à la Saint-Valentin.', 'Première lettre : A'] },
  { word: 'JOIE', hints: ['Émotion positive liée au bonheur.', 'On la ressent quand une bonne nouvelle arrive.', 'Première lettre : J'] },
  { word: 'RIRE', hints: ['Réaction fréquente à une blague.', 'Il accompagne souvent un fou rire.', 'Première lettre : R'] },
  { word: 'DANSE', hints: ['Activité artistique faite en musique.', 'Elle utilise des pas et des mouvements du corps.', 'Première lettre : D'] },
  { word: 'MUSIQUE', hints: ['Art des sons et des mélodies.', 'On l’écoute avec des chansons ou des instruments.', 'Première lettre : M'] },
  { word: 'SPORT', hints: ['Activité physique souvent pratiquée avec des règles.', 'Le football et le tennis en sont des exemples.', 'Première lettre : S'] },
  { word: 'ECOLE', hints: ['Lieu où les élèves apprennent.', 'On y va en classe avec un professeur.', 'Première lettre : E'] },
  { word: 'ELEVE', hints: ['Personne qui apprend dans une classe.', 'Il ou elle suit les cours à l’école.', 'Première lettre : E'] },
  { word: 'PROF', hints: ['Mot familier pour désigner une personne qui enseigne.', 'Il ou elle donne des cours aux élèves.', 'Première lettre : P'] },
];

export function scoreWordleGuess(word, guess) {
  const target = String(word || '').toUpperCase();
  const attempt = String(guess || '').toUpperCase();
  if (target.length !== attempt.length) throw new Error('La proposition doit avoir la même longueur que le mot.');

  const targetLetters = target.split('');
  const guessLetters = attempt.split('');
  const used = new Array(target.length).fill(false);
  const marks = new Array(target.length).fill('⬜');

  guessLetters.forEach((letter, index) => {
    if (letter === targetLetters[index]) {
      marks[index] = '🟩';
      used[index] = true;
    }
  });
  guessLetters.forEach((letter, index) => {
    if (marks[index] !== '🟩') {
      const targetIndex = targetLetters.findIndex((targetLetter, i) => targetLetter === letter && !used[i]);
      if (targetIndex !== -1) {
        marks[index] = '🟨';
        used[targetIndex] = true;
      }
    }
  });

  return marks;
}

export function getNextWordleHint(game) {
  const hint = game.hints[game.hintsUsed];
  if (!hint) return null;
  game.hintsUsed += 1;
  return hint;
}
