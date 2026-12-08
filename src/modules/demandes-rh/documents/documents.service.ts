import { Injectable } from "@nestjs/common";
import { PrismaDemandesService } from "../../../prisma-demandes/prisma-demandes.service";

/**
 * Numérotation officielle, par année, à la suite du dernier numéro attribué
 * (et non du nombre de demandes : une suppression ne fait jamais réutiliser un numéro).
 *   Demande              : AGY-DEM-2027-00001
 *   Permission / congé   : AGY-PERM-2027-00001
 *   Ordre de mission     : AGY-ODM-2027-00001
 *   Commande d'intervention : AGY-INT-2027-00001
 */
@Injectable()
export class DocumentsService {
  constructor(private readonly prisma: PrismaDemandesService) {}

  private async suivant(champ: "numeroDemande" | "numeroTitre", prefixe: string): Promise<string> {
    const dernier = await this.prisma.demandes_rh.findFirst({
      where: { [champ]: { startsWith: prefixe } },
      orderBy: { [champ]: "desc" },
      select: { numeroDemande: true, numeroTitre: true },
    });
    const valeur = dernier?.[champ] ?? "";
    const seq = Number(valeur.slice(prefixe.length)) || 0;
    return `${prefixe}${String(seq + 1).padStart(5, "0")}`;
  }

  async genererNumeroDemande(annee: number = new Date().getFullYear()): Promise<string> {
    return this.suivant("numeroDemande", `AGY-DEM-${annee}-`);
  }

  /** Préfixe selon le document : ordre de mission, commande d'intervention ou titre d'absence */
  async genererNumeroTitre(annee: number = new Date().getFullYear(), codeType?: string, categorie?: string): Promise<string> {
    const nature =
      codeType === "INTERVENTION_TERRAIN" ? "INT" : categorie === "MISSION" || codeType === "ORDRE_MISSION" ? "ODM" : "PERM";
    return this.suivant("numeroTitre", `AGY-${nature}-${annee}-`);
  }
}
