// ============================================================
// modules/caisse/piece-pdf.ts
// PDF de la pièce de caisse, produit au moment de l'édition et
// archivé dans le dossier (dépôt GED) avec son empreinte SHA-256.
// Le contenu vient uniquement du dossier enregistré.
// ============================================================

import PDFDocument = require("pdfkit");
import { formatFcfa } from "./caisse-evenements.service";
import { LIBELLE_ROLE, LIBELLE_TYPE_DEMANDE } from "./caisse.workflow";

export interface DonneesPiece {
  numero: string;
  reference: string;
  type: string;
  demandeurNom: string | null;
  beneficiaire: string | null;
  motif: string;
  montant: number;
  editeLe: Date;
  editeurNom: string | null;
  validations: Array<{ role: string; valideurNom: string | null; createdAt: Date }>;
}

const ORANGE = "#F0822A";
const GRIS = "#475569";
const BORDURE = "#CBD5E1";

function dateHeure(d: Date): string {
  return d.toLocaleString("fr-FR", { timeZone: "Africa/Abidjan", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** Montant en lettres (FCFA entiers) */
export function montantEnLettres(n: number): string {
  const u = ["", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf", "dix", "onze", "douze", "treize", "quatorze", "quinze", "seize"];
  const dz = ["", "dix", "vingt", "trente", "quarante", "cinquante", "soixante", "soixante", "quatre-vingt", "quatre-vingt"];
  const cent = (x: number): string => {
    if (x <= 16) return u[x];
    if (x < 20) return `dix-${u[x - 10]}`;
    const d = Math.floor(x / 10);
    let r = x % 10;
    if (d === 7 || d === 9) r += 10;
    if (r === 0) return d === 8 ? "quatre-vingts" : dz[d];
    if ((r === 1 || r === 11) && d < 8) return `${dz[d]} et ${u[r]}`;
    return `${dz[d]}-${r < 17 ? u[r] : `dix-${u[r - 10]}`}`;
  };
  const mille = (x: number): string => {
    const c = Math.floor(x / 100);
    const r = x % 100;
    const tc = c === 0 ? "" : c === 1 ? "cent" : `${u[c]} cent${r === 0 ? "s" : ""}`;
    return [tc, r ? cent(r) : ""].filter(Boolean).join(" ");
  };
  if (n === 0) return "zéro";
  const p: string[] = [];
  const mds = Math.floor(n / 1e9), mns = Math.floor((n % 1e9) / 1e6), mil = Math.floor((n % 1e6) / 1e3), r = n % 1e3;
  if (mds) p.push(`${mille(mds)} milliard${mds > 1 ? "s" : ""}`);
  if (mns) p.push(`${mille(mns)} million${mns > 1 ? "s" : ""}`);
  if (mil) p.push(mil === 1 ? "mille" : `${mille(mil).replace(/(cent|vingt)s$/, "$1")} mille`);
  if (r) p.push(mille(r));
  return p.join(" ");
}

export function genererPiecePdf(d: DonneesPiece): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 50, info: { Title: `Pièce de caisse ${d.numero}`, Author: "Portail Agilly" } });
    const morceaux: Buffer[] = [];
    doc.on("data", (c: Buffer) => morceaux.push(c));
    doc.on("end", () => resolve(Buffer.concat(morceaux)));
    doc.on("error", reject);

    const gauche = 50;
    const largeur = doc.page.width - 100;

    // En-tête
    doc.rect(gauche, 50, largeur, 4).fill(ORANGE);
    doc.fillColor("#0F172A").font("Helvetica-Bold").fontSize(16).text("AGILLY", gauche, 66);
    doc.font("Helvetica").fontSize(8).fillColor(GRIS).text("22 rue des Carrossiers, Treichville – Zone 3, Abidjan, Côte d'Ivoire", gauche, 86);
    doc.font("Helvetica-Bold").fontSize(18).fillColor("#0F172A").text("PIÈCE DE CAISSE", gauche, 120, { width: largeur, align: "center" });
    doc.font("Helvetica").fontSize(10).fillColor(GRIS).text(`${LIBELLE_TYPE_DEMANDE[d.type] ?? d.type} · Direction Financière et Comptable`, { width: largeur, align: "center" });
    doc.moveDown(0.4).font("Helvetica-Bold").fontSize(13).fillColor(ORANGE).text(`N° ${d.numero}`, { width: largeur, align: "center" });

    // Tableau des informations
    const lettres = montantEnLettres(d.montant);
    const lignes: Array<[string, string]> = [
      ["Référence de la demande", d.reference],
      ["Date d'édition", dateHeure(d.editeLe)],
      ["Demandeur", d.demandeurNom ?? "—"],
      ["Bénéficiaire", d.beneficiaire || d.demandeurNom || "—"],
      ["Motif", d.motif],
      ["Montant", formatFcfa(d.montant)],
      ["Montant en lettres", `${lettres.charAt(0).toUpperCase()}${lettres.slice(1)} francs CFA`],
    ];
    let y = 200;
    const col = 160;
    doc.fontSize(10);
    for (const [k, v] of lignes) {
      const h = Math.max(22, doc.heightOfString(v, { width: largeur - col - 16 }) + 12);
      doc.rect(gauche, y, col, h).fillAndStroke("#F8FAFC", BORDURE);
      doc.rect(gauche + col, y, largeur - col, h).stroke(BORDURE);
      doc.fillColor("#0F172A").font("Helvetica-Bold").text(k, gauche + 8, y + 6, { width: col - 16 });
      doc.font("Helvetica").text(v, gauche + col + 8, y + 6, { width: largeur - col - 16 });
      y += h;
    }

    // Validations
    y += 18;
    doc.font("Helvetica-Bold").fontSize(9).fillColor(GRIS).text("VALIDATIONS ÉLECTRONIQUES", gauche, y);
    y += 14;
    const c1 = 170, c2 = 200;
    const entete = (yy: number) => {
      doc.rect(gauche, yy, largeur, 20).fillAndStroke("#F8FAFC", BORDURE);
      doc.fillColor("#0F172A").font("Helvetica-Bold").fontSize(9);
      doc.text("Niveau", gauche + 6, yy + 6).text("Valideur", gauche + c1 + 6, yy + 6).text("Date", gauche + c1 + c2 + 6, yy + 6);
    };
    entete(y);
    y += 20;
    doc.font("Helvetica").fontSize(9);
    for (const v of d.validations) {
      doc.rect(gauche, y, largeur, 20).stroke(BORDURE);
      doc.fillColor("#0F172A").text(LIBELLE_ROLE[v.role] ?? v.role, gauche + 6, y + 6, { width: c1 - 12 });
      doc.text(v.valideurNom ?? "—", gauche + c1 + 6, y + 6, { width: c2 - 12 });
      doc.text(dateHeure(v.createdAt), gauche + c1 + c2 + 6, y + 6);
      y += 20;
    }

    // Bon de caisse : signatures manuscrites lors de la remise
    y += 22;
    doc.font("Helvetica-Bold").fontSize(9).fillColor(GRIS).text("BON DE CAISSE · REMISE DES FONDS", gauche, y);
    y += 14;
    const demi = (largeur - 16) / 2;
    for (const [i, titre] of ["Remis par (caisse)", "Reçu par (bénéficiaire)"].entries()) {
      const x = gauche + i * (demi + 16);
      doc.rect(x, y, demi, 80).stroke(BORDURE);
      doc.fillColor("#0F172A").font("Helvetica-Bold").fontSize(9).text(titre, x + 8, y + 8);
      doc.font("Helvetica").fontSize(8).fillColor(GRIS).text("Nom, date et signature", x + 8, y + 22);
    }

    // Pied
    doc.font("Helvetica").fontSize(7.5).fillColor(GRIS).text(
      `Pièce éditée par ${d.editeurNom ?? "la caisse"} depuis le Portail Agilly le ${dateHeure(d.editeLe)}. Numéro unique, non réutilisable. ` +
        `Le bon signé est scanné et archivé dans le dossier ${d.reference}. SARL au capital de 1 000 000 FCFA — RCCM CI-ABJ-2018-B-13515`,
      gauche,
      doc.page.height - 90,
      { width: largeur, align: "center" },
    );
    doc.end();
  });
}
