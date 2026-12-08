import { Injectable, BadRequestException } from "@nestjs/common";
import { PrismaDemandesService } from "../../../prisma-demandes/prisma-demandes.service";
import { PrismaService } from "../../../prisma/prisma.service";
import { AjusterSoldeDto } from "./dto/ajuster-solde.dto";

/** Demandes qui consomment des jours (les annulées et refusées ne comptent pas) */
const STATUTS_ACTIFS_EXCLUS = ["ANNULEE", "REFUSEE"];
const CODE_RECUPERATION = "RECUPERATION";

export interface RapportImportSoldes {
  importes: number;
  inconnus: string[];
  invalides: string[];
}

@Injectable()
export class SoldesService {
  constructor(
    private readonly prisma: PrismaDemandesService,
    private readonly prismaShared: PrismaService,
  ) {}

  // ── Récupérations : jours crédités par la RH − jours des demandes de récupération ──
  async soldeRecuperation(salarieId: string, annee: number) {
    const [credits, demandes] = await Promise.all([
      this.prisma.credits_recuperation.aggregate({ where: { salarieId, annee }, _sum: { jours: true } }),
      this.prisma.demandes_rh.findMany({
        where: {
          salarieId,
          statut: { notIn: STATUTS_ACTIFS_EXCLUS },
          typeDemande: { code: CODE_RECUPERATION },
          dateDebut: { gte: new Date(`${annee}-01-01`), lte: new Date(`${annee}-12-31T23:59:59`) },
        },
        select: { nombreJours: true },
      }),
    ]);
    const acquises = Number(credits._sum.jours ?? 0);
    const prises = demandes.reduce((t, d) => t + Number(d.nombreJours), 0);
    return { acquises, prises, solde: Math.round((acquises - prises) * 10) / 10 };
  }

  /** Refuse une demande de récupération qui dépasse les jours disponibles */
  async verifierRecuperation(salarieId: string, nbJours: number, annee: number, demandeExclue?: string) {
    const r = await this.soldeRecuperation(salarieId, annee);
    let disponible = r.solde;
    if (demandeExclue) {
      const d = await this.prisma.demandes_rh.findUnique({ where: { id: demandeExclue }, select: { nombreJours: true } });
      disponible += Number(d?.nombreJours ?? 0);
    }
    if (disponible < nbJours) {
      throw new BadRequestException(
        `Jours de récupération insuffisants : ${disponible} jour(s) disponible(s) pour une demande de ${nbJours} jour(s).`
      );
    }
  }

  async crediterRecuperation(salarieId: string, body: { jours?: unknown; motif?: unknown }, auteurNom?: string, annee: number = new Date().getFullYear()) {
    const jours = Number(body.jours);
    const motif = typeof body.motif === "string" ? body.motif.trim().slice(0, 300) : "";
    if (!Number.isFinite(jours) || jours === 0 || Math.abs(jours) > 30 || Math.round(jours * 2) !== jours * 2) {
      throw new BadRequestException("Nombre de jours invalide (demi-journées acceptées, 30 jours au plus, négatif pour corriger).");
    }
    if (!motif) throw new BadRequestException("Le motif du crédit est obligatoire (ex. : samedi 12 travaillé).");
    await this.prisma.credits_recuperation.create({ data: { salarieId, annee, jours, motif, auteurNom: auteurNom ?? null } });
    return this.soldeRecuperation(salarieId, annee);
  }

  async listeCreditsRecuperation(salarieId: string, annee: number) {
    return this.prisma.credits_recuperation.findMany({ where: { salarieId, annee }, orderBy: { createdAt: "desc" } });
  }

  // ── Congés payés ──
  async getSoldeSalarie(salarieId: string, annee: number = new Date().getFullYear()) {
    let solde = await this.prisma.soldes_conges.findUnique({
      where: {
        salarieId_annee: {
          salarieId,
          annee,
        },
      },
    });

    if (!solde) {
      // Auto-création initiale (à remplacer par le solde réel importé par la RH)
      solde = await this.prisma.soldes_conges.create({
        data: {
          salarieId,
          annee,
          joursAcquis: 26.0,
          joursPris: 0.0,
          joursEnAttente: 0.0,
          reliquatN1: 0.0,
        },
      });
    }

    const acquis = Number(solde.joursAcquis) + Number(solde.reliquatN1);
    const pris = Number(solde.joursPris);
    const enAttente = Number(solde.joursEnAttente);
    const soldeRestantNet = Math.max(0, acquis - pris - enAttente);

    return {
      ...solde,
      totalDroits: acquis,
      soldeRestantNet,
      recuperations: await this.soldeRecuperation(salarieId, annee),
    };
  }

  async getAllSoldes(annee: number = new Date().getFullYear()) {
    const [list, credits] = await Promise.all([
      this.prisma.soldes_conges.findMany({ where: { annee } }),
      this.prisma.credits_recuperation.groupBy({ by: ["salarieId"], where: { annee }, _sum: { jours: true } }),
    ]);
    const creditsPar = new Map(credits.map((c) => [c.salarieId, Number(c._sum.jours ?? 0)]));

    return list.map((s) => {
      const acquis = Number(s.joursAcquis) + Number(s.reliquatN1);
      const pris = Number(s.joursPris);
      const enAttente = Number(s.joursEnAttente);
      return {
        ...s,
        totalDroits: acquis,
        soldeRestantNet: Math.max(0, acquis - pris - enAttente),
        recuperationsAcquises: creditsPar.get(s.salarieId) ?? 0,
      };
    });
  }

  async reserverJours(salarieId: string, nbJours: number, annee: number = new Date().getFullYear()) {
    const solde = await this.getSoldeSalarie(salarieId, annee);
    if (solde.soldeRestantNet < nbJours) {
      throw new BadRequestException(
        `Solde de congés insuffisant : solde net disponible de ${solde.soldeRestantNet} jour(s) pour une demande de ${nbJours} jour(s).`
      );
    }

    await this.prisma.soldes_conges.update({
      where: {
        salarieId_annee: {
          salarieId,
          annee,
        },
      },
      data: {
        joursEnAttente: {
          increment: nbJours,
        },
      },
    });
  }

  async libererJours(salarieId: string, nbJours: number, annee: number = new Date().getFullYear()) {
    await this.prisma.soldes_conges.update({
      where: {
        salarieId_annee: {
          salarieId,
          annee,
        },
      },
      data: {
        joursEnAttente: {
          decrement: nbJours,
        },
      },
    });
  }

  async debiterJoursDefinitif(salarieId: string, nbJours: number, annee: number = new Date().getFullYear()) {
    await this.prisma.soldes_conges.update({
      where: {
        salarieId_annee: {
          salarieId,
          annee,
        },
      },
      data: {
        joursEnAttente: {
          decrement: nbJours,
        },
        joursPris: {
          increment: nbJours,
        },
      },
    });
  }

  /**
   * Fixe les droits acquis (et le reliquat) d'un salarié pour l'année ; crée le solde
   * s'il n'existe pas. Chaque modification est tracée dans historique_soldes.
   */
  async ajusterSolde(
    salarieId: string,
    dto: AjusterSoldeDto,
    auteurNom: string,
    annee: number = new Date().getFullYear(),
    source: "AJUSTEMENT" | "IMPORT" = "AJUSTEMENT",
  ) {
    if (!Number.isFinite(dto.joursAcquis) || dto.joursAcquis < 0 || dto.joursAcquis > 100) {
      throw new BadRequestException("Jours acquis invalides (entre 0 et 100).");
    }
    if (dto.reliquatN1 !== undefined && (!Number.isFinite(dto.reliquatN1) || dto.reliquatN1 < 0 || dto.reliquatN1 > 100)) {
      throw new BadRequestException("Reliquat invalide (entre 0 et 100).");
    }
    const avant = await this.prisma.soldes_conges.findUnique({
      where: { salarieId_annee: { salarieId, annee } },
    });

    // Crée le solde s'il n'existe pas encore (salarié qui n'a jamais fait de demande)
    const updated = await this.prisma.soldes_conges.upsert({
      where: {
        salarieId_annee: {
          salarieId,
          annee,
        },
      },
      update: {
        joursAcquis: dto.joursAcquis,
        ...(dto.reliquatN1 !== undefined ? { reliquatN1: dto.reliquatN1 } : {}),
      },
      create: {
        salarieId,
        annee,
        joursAcquis: dto.joursAcquis,
        reliquatN1: dto.reliquatN1 ?? 0,
      },
    });

    await this.prisma.historique_soldes.create({
      data: {
        salarieId,
        annee,
        ancienAcquis: avant?.joursAcquis ?? null,
        nouveauAcquis: updated.joursAcquis,
        ancienReliquat: avant?.reliquatN1 ?? null,
        nouveauReliquat: updated.reliquatN1,
        motif: dto.motif?.trim() || (source === "IMPORT" ? "Import des soldes" : "Ajustement"),
        source,
        auteurNom: auteurNom || null,
      },
    });

    return updated;
  }

  async historique(salarieId: string, annee: number) {
    return this.prisma.historique_soldes.findMany({ where: { salarieId, annee }, orderBy: { createdAt: "desc" } });
  }

  /**
   * Import des soldes réels depuis Excel (copier-coller) : une ligne par salarié,
   * « e-mail ; jours acquis ; reliquat (facultatif) » — séparateur ; ou tabulation.
   * Les lignes d'en-tête et les e-mails inconnus sont signalés, jamais devinés.
   */
  async importer(texte: unknown, auteurNom: string, annee: number = new Date().getFullYear()): Promise<RapportImportSoldes> {
    if (typeof texte !== "string" || !texte.trim()) throw new BadRequestException("Collez au moins une ligne.");
    const lignes = texte.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2000);
    const rapport: RapportImportSoldes = { importes: 0, inconnus: [], invalides: [] };

    const comptes = await this.prismaShared.utilisateurs_cache.findMany({ select: { id_microsoft: true, email: true } });
    const parEmail = new Map(comptes.map((c) => [c.email.toLowerCase(), c.id_microsoft]));
    const nombre = (v?: string) => (v === undefined || v.trim() === "" ? undefined : Number(v.trim().replace(",", ".")));

    for (const ligne of lignes) {
      const [email, acquisTexte, reliquatTexte] = ligne.split(/[;\t]/).map((c) => c.trim());
      const acquis = nombre(acquisTexte);
      const reliquat = nombre(reliquatTexte);
      if (!email?.includes("@")) {
        // En-tête : ignorée ; ligne avec des chiffres mais sans e-mail : signalée
        if (/\d/.test(ligne)) rapport.invalides.push(ligne);
        continue;
      }
      if (acquis === undefined || !Number.isFinite(acquis) || (reliquat !== undefined && !Number.isFinite(reliquat))) {
        rapport.invalides.push(ligne);
        continue;
      }
      const salarieId = parEmail.get(email.toLowerCase());
      if (!salarieId) {
        rapport.inconnus.push(email);
        continue;
      }
      try {
        await this.ajusterSolde(
          salarieId,
          { joursAcquis: acquis, reliquatN1: reliquat, motif: "Import des soldes" },
          auteurNom,
          annee,
          "IMPORT",
        );
        rapport.importes++;
      } catch {
        rapport.invalides.push(ligne);
      }
    }
    return rapport;
  }
}
