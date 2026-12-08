// ============================================================
// modules/demandes-rh/utils/date-calcul.util.ts
// Décompte des jours ouvrés : ni samedi, ni dimanche, ni jour férié de
// Côte d'Ivoire. Jours fériés calculés pour n'importe quelle année
// (dates fixes + lundi de Pâques, Ascension, lundi de Pentecôte).
// Même règle que le portail (rheval/lib/utils/joursFeries.ts).
// Les fêtes musulmanes, fixées chaque année par décret, sont saisies par la RH
// (table jours_feries) et passées au décompte via `feriesSaisis`.
// ============================================================

const LIBELLES_FIXES: Array<[string, string]> = [
  ["01-01", "Jour de l’An"],
  ["05-01", "Fête du Travail"],
  ["08-07", "Fête de l’Indépendance"],
  ["08-15", "Assomption"],
  ["11-01", "Toussaint"],
  ["11-15", "Journée nationale de la Paix"],
  ["12-25", "Noël"],
];

const deuxChiffres = (n: number) => String(n).padStart(2, "0");
export const cleDate = (d: Date) => `${d.getFullYear()}-${deuxChiffres(d.getMonth() + 1)}-${deuxChiffres(d.getDate())}`;

/** Dimanche de Pâques (calendrier grégorien, algorithme de Meeus/Jones/Butcher) */
function paques(annee: number): Date {
  const a = annee % 19;
  const b = Math.floor(annee / 100);
  const c = annee % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mois = Math.floor((h + l - 7 * m + 114) / 31);
  const jour = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(annee, mois - 1, jour);
}

const cache = new Map<number, Map<string, string>>();

/** Jours fériés calculés de l'année : « AAAA-MM-JJ » → libellé */
export function joursFeriesCalcules(annee: number): Map<string, string> {
  const connu = cache.get(annee);
  if (connu) return connu;
  const feries = new Map<string, string>(LIBELLES_FIXES.map(([mmjj, l]) => [`${annee}-${mmjj}`, l]));
  const p = paques(annee);
  const apres = (j: number) => cleDate(new Date(p.getFullYear(), p.getMonth(), p.getDate() + j));
  feries.set(apres(1), "Lundi de Pâques");
  feries.set(apres(39), "Ascension");
  feries.set(apres(50), "Lundi de Pentecôte");
  cache.set(annee, feries);
  return feries;
}

/** Jours fériés calculés de l'année, au format AAAA-MM-JJ */
export function joursFeriesDeLAnnee(annee: number): Set<string> {
  return new Set(joursFeriesCalcules(annee).keys());
}

/** `feriesSaisis` : jours fériés à date variable enregistrés par la RH (AAAA-MM-JJ) */
export function isJourOuvre(date: Date, feriesSaisis?: Set<string>): boolean {
  const day = date.getDay();
  // 0 = Dimanche, 6 = Samedi
  if (day === 0 || day === 6) return false;
  const cle = cleDate(date);
  return !joursFeriesCalcules(date.getFullYear()).has(cle) && !feriesSaisis?.has(cle);
}

export function calculerNombreJoursOuvres(
  dateDebut: Date,
  dateFin: Date,
  demiJourneeDebut: boolean = false,
  demiJourneeFin: boolean = false,
  feriesSaisis?: Set<string>
): number {
  if (dateDebut > dateFin) {
    throw new Error("La date de début ne peut pas être postérieure à la date de fin.");
  }

  let jours = 0;
  const current = new Date(dateDebut);
  current.setHours(0, 0, 0, 0);

  const end = new Date(dateFin);
  end.setHours(0, 0, 0, 0);

  while (current <= end) {
    if (isJourOuvre(current, feriesSaisis)) {
      jours += 1.0;
    }
    current.setDate(current.getDate() + 1);
  }

  // Déductions pour les demi-journées
  if (jours > 0) {
    if (demiJourneeDebut) {
      jours -= 0.5; // Commence l'après-midi
    }
    if (demiJourneeFin) {
      jours -= 0.5; // Se termine le matin
    }
  }

  return Math.max(0.5, jours);
}
