// ============================================================
// modules/demandes-rh/jours-feries/jours-feries.service.ts
// Jours fériés d'une année : ceux que l'application calcule (dates fixes,
// lundi de Pâques, Ascension, lundi de Pentecôte) et ceux que la RH saisit
// (fêtes musulmanes fixées par décret, jours exceptionnels).
// ============================================================

import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaDemandesService } from "../../../prisma-demandes/prisma-demandes.service";
import { joursFeriesCalcules } from "../utils/date-calcul.util";

export interface JourFerie {
  id: string | null;
  date: string; // AAAA-MM-JJ
  libelle: string;
  /** CALCULE : géré par l'application ; SAISI : ajouté par la RH (supprimable) */
  source: "CALCULE" | "SAISI";
  creeParNom?: string | null;
}

const enCle = (d: Date) => d.toISOString().split("T")[0];

@Injectable()
export class JoursFeriesService {
  constructor(private readonly prisma: PrismaDemandesService) {}

  /** Tous les jours fériés de l'année, triés par date */
  async liste(annee: number): Promise<JourFerie[]> {
    const saisis = await this.prisma.jours_feries.findMany({
      where: { date: { gte: new Date(`${annee}-01-01`), lte: new Date(`${annee}-12-31`) } },
      orderBy: { date: "asc" },
    });
    const calcules: JourFerie[] = [...joursFeriesCalcules(annee).entries()].map(([date, libelle]) => ({
      id: null,
      date,
      libelle,
      source: "CALCULE",
    }));
    const ajoutes: JourFerie[] = saisis.map((j) => ({
      id: j.id,
      date: enCle(j.date),
      libelle: j.libelle,
      source: "SAISI",
      creeParNom: j.creeParNom,
    }));
    return [...calcules, ...ajoutes].sort((a, b) => a.date.localeCompare(b.date));
  }

  /** Jours saisis par la RH entre deux dates, pour le décompte des jours ouvrés */
  async saisisEntre(debut: Date, fin: Date): Promise<Set<string>> {
    const lignes = await this.prisma.jours_feries.findMany({
      where: { date: { gte: new Date(enCle(debut)), lte: new Date(enCle(fin)) } },
      select: { date: true },
    });
    return new Set(lignes.map((l) => enCle(l.date)));
  }

  async ajouter(body: { date?: unknown; libelle?: unknown }, auteurNom?: string): Promise<JourFerie> {
    const date = typeof body.date === "string" ? body.date.trim() : "";
    const libelle = typeof body.libelle === "string" ? body.libelle.trim().slice(0, 100) : "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(date).getTime())) {
      throw new BadRequestException("Date invalide (format attendu : AAAA-MM-JJ).");
    }
    if (!libelle) throw new BadRequestException("Le libellé du jour férié est obligatoire.");

    const annee = Number(date.slice(0, 4));
    const dejaCalcule = joursFeriesCalcules(annee).get(date);
    if (dejaCalcule) {
      throw new BadRequestException(`Le ${date} est déjà férié (${dejaCalcule}).`);
    }
    const existant = await this.prisma.jours_feries.findUnique({ where: { date: new Date(date) } });
    if (existant) {
      throw new BadRequestException(`Le ${date} est déjà enregistré (${existant.libelle}).`);
    }

    const cree = await this.prisma.jours_feries.create({
      data: { date: new Date(date), libelle, creeParNom: auteurNom ?? null },
    });
    return { id: cree.id, date, libelle: cree.libelle, source: "SAISI", creeParNom: cree.creeParNom };
  }

  async supprimer(id: string): Promise<{ success: true }> {
    const existant = await this.prisma.jours_feries.findUnique({ where: { id } });
    if (!existant) throw new NotFoundException("Jour férié introuvable.");
    await this.prisma.jours_feries.delete({ where: { id } });
    return { success: true };
  }
}
