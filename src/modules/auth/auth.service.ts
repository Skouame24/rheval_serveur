import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { mapUserToDto } from '../../common/user.mapper';
import type { UtilisateurAuth } from '../../common/auth/auth.constants';
import { invaliderCacheAuth } from '../../common/auth/auth.guard';

@Injectable()
export class AuthService {
  private readonly logger = new Logger('AuthService');
  private cachedDrhUser: any = null;
  private lastDrhFetch = 0;

  constructor(private prisma: PrismaService) {}

  private async getDrhUser() {
    const now = Date.now();
    // Cache DRH user for 5 minutes in memory to avoid repetitive queries
    if (this.cachedDrhUser && now - this.lastDrhFetch < 300_000) {
      return this.cachedDrhUser;
    }
    this.cachedDrhUser = await this.prisma.utilisateurs_cache.findFirst({
      where: { role: 'DRH' },
    });
    this.lastDrhFetch = now;
    return this.cachedDrhUser;
  }

  /**
   * Synchronise le profil Microsoft de l'utilisateur connecté.
   * - L'identité (id_microsoft, e-mail) vient du jeton vérifié, jamais du corps.
   * - Le rôle n'est jamais pris dans le corps : à la création, on utilise le rôle
   *   calculé par le SSO côté serveur du portail ; ensuite, la base fait foi.
   */
  async syncSession(
    body: {
      nom?: string;
      prenom?: string;
      poste?: string;
      departement?: string;
      telephone?: string;
      managerId?: string;
    },
    utilisateur: UtilisateurAuth,
  ) {
    const data = {
      ...body,
      nom: body.nom || utilisateur.nom || utilisateur.email.split('@')[0],
      id_microsoft: utilisateur.id,
      email: utilisateur.email,
      role: utilisateur.roleSso,
    };
    const fullName = `${data.prenom ? data.prenom + ' ' : ''}${data.nom}`.trim();

    let user = await this.prisma.utilisateurs_cache.findUnique({
      where: { id_microsoft: data.id_microsoft },
    });

    if (!user && data.email) {
      user = await this.prisma.utilisateurs_cache.findUnique({
        where: { email: data.email },
      });
    }

    let modifie = false;
    if (user) {
      // Éviter les écritures SQL inutiles si les données n'ont pas changé (accélère considérablement les requêtes)
      const needsUpdate =
        (fullName && fullName !== user.nom) ||
        (data.email && data.email !== user.email) ||
        (data.poste && data.poste !== user.poste) ||
        (data.departement && data.departement !== user.departement) ||
        (data.telephone && data.telephone !== user.telephone) ||
        (!user.role && data.role) ||
        (!user.managerId && data.managerId);

      if (needsUpdate) {
        modifie = true;
        user = await this.prisma.utilisateurs_cache.update({
          where: { id_microsoft: user.id_microsoft },
          data: {
            nom: fullName || data.nom || user.nom,
            ...(data.email ? { email: data.email } : {}),
            ...(data.poste ? { poste: data.poste } : {}),
            ...(data.departement ? { departement: data.departement } : {}),
            ...(data.telephone ? { telephone: data.telephone } : {}),
            ...(user.role ? {} : data.role ? { role: data.role } : {}),
            ...(user.managerId ? {} : data.managerId ? { managerId: data.managerId } : {}),
            updatedAt: new Date(),
          },
        });
      }
    } else {
      modifie = true;
      user = await this.prisma.utilisateurs_cache.create({
        data: {
          id_microsoft: data.id_microsoft,
          nom: fullName || data.nom,
          email: data.email,
          poste: data.poste,
          departement: data.departement,
          telephone: data.telephone,
          role: data.role || 'SALARIE',
          managerId: data.managerId,
          updatedAt: new Date(),
        },
      });
    }

    // Le garde relira le compte à jour au prochain appel
    if (modifie) invaliderCacheAuth();

    // Campagne ouverte : la fiche du salarié existe dès sa connexion
    if (user.managerId) await this.assurerFiche(user.id_microsoft);

    // Récupération en parallèle N1 + DRH (divise le temps d'attente réseau par 2)
    const [n1User, drhUser] = await Promise.all([
      user.managerId
        ? this.prisma.utilisateurs_cache.findUnique({
            where: { id_microsoft: user.managerId },
          })
        : Promise.resolve(null),
      this.getDrhUser(),
    ]);

    let n2User = null;
    if (n1User?.managerId) {
      n2User = await this.prisma.utilisateurs_cache.findUnique({
        where: { id_microsoft: n1User.managerId },
      });
    }

    return {
      success: true,
      message: 'Session synchronisée avec succès',
      user: mapUserToDto(user, n1User, n2User, drhUser),
    };
  }

  /**
   * Enregistre les collaborateurs directs du responsable connecté (source : Microsoft 365).
   * - Collaborateur inconnu : compte créé, rattaché au responsable, SANS rôle
   *   (son rôle sera fixé par le SSO à sa première connexion).
   * - Collaborateur connu : rattachement mis à jour si Microsoft indique ce responsable.
   * Le rôle d'un compte existant n'est jamais modifié ici.
   */
  /** Nettoie une liste de personnes venant de Microsoft 365 (id = GUID Entra, e-mail obligatoire) */
  private personnesMicrosoft(liste: unknown, max: number, exclure: string) {
    return (Array.isArray(liste) ? liste : [])
      .slice(0, max)
      .map((c: any) => ({
        id: typeof c?.id === 'string' ? c.id.trim() : '',
        email: typeof c?.email === 'string' ? c.email.trim().toLowerCase() : '',
        nom: typeof c?.nom === 'string' ? c.nom.trim().slice(0, 200) : '',
        poste: typeof c?.poste === 'string' ? c.poste.trim().slice(0, 200) : undefined,
        departement: typeof c?.departement === 'string' ? c.departement.trim().slice(0, 200) : undefined,
      }))
      .filter((c) => /^[0-9a-f-]{36}$/i.test(c.id) && c.email.includes('@') && c.id !== exclure);
  }

  private async comptePar(id: string, email: string) {
    return (
      (await this.prisma.utilisateurs_cache.findUnique({ where: { id_microsoft: id } })) ??
      (await this.prisma.utilisateurs_cache.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } }))
    );
  }

  /**
   * Chaîne hiérarchique de l'utilisateur connecté, lue dans Microsoft 365 :
   * chaine[0] = son N+1, chaine[1] = son N+2, etc. Chaque manager est enregistré
   * (créé sans rôle s'il ne s'est jamais connecté) et rattaché à son propre manager.
   * Ainsi le N+2 est connu même s'il ne s'est pas encore connecté.
   */
  async synchroniserHierarchie(liste: unknown, utilisateur: UtilisateurAuth) {
    const chaine = this.personnesMicrosoft(liste, 15, utilisateur.id);
    let crees = 0;
    let rattaches = 0;
    for (let i = 0; i < chaine.length; i++) {
      const c = chaine[i];
      const managerDuManager = chaine[i + 1]?.id ?? null;
      const existant = await this.comptePar(c.id, c.email);
      if (existant) {
        if (managerDuManager && existant.managerId !== managerDuManager) {
          await this.prisma.utilisateurs_cache.update({
            where: { id_microsoft: existant.id_microsoft },
            data: { managerId: managerDuManager, updatedAt: new Date() },
          });
          rattaches++;
        }
      } else {
        await this.prisma.utilisateurs_cache.create({
          data: {
            id_microsoft: c.id,
            nom: c.nom || c.email.split('@')[0],
            email: c.email,
            poste: c.poste,
            departement: c.departement,
            managerId: managerDuManager,
            role: null,
            updatedAt: new Date(),
          },
        });
        crees++;
      }
      if (managerDuManager) await this.assurerFiche(existant?.id_microsoft ?? c.id);
    }

    // Le N+1 indiqué par Microsoft fait foi pour l'utilisateur lui-même
    if (chaine[0]) {
      const moi = await this.prisma.utilisateurs_cache.findUnique({ where: { id_microsoft: utilisateur.id } });
      if (moi && moi.managerId !== chaine[0].id) {
        await this.prisma.utilisateurs_cache.update({
          where: { id_microsoft: utilisateur.id },
          data: { managerId: chaine[0].id, updatedAt: new Date() },
        });
        rattaches++;
      }
    }

    if (crees || rattaches) invaliderCacheAuth();
    return { recus: chaine.length, crees, rattaches };
  }

  async synchroniserEquipe(liste: unknown, responsable: UtilisateurAuth) {
    const collaborateurs = this.personnesMicrosoft(liste, 500, responsable.id);

    let crees = 0;
    let rattaches = 0;
    for (const c of collaborateurs) {
      const existant = await this.comptePar(c.id, c.email);

      if (existant) {
        if (existant.managerId !== responsable.id) {
          await this.prisma.utilisateurs_cache.update({
            where: { id_microsoft: existant.id_microsoft },
            data: {
              managerId: responsable.id,
              ...(existant.poste ? {} : c.poste ? { poste: c.poste } : {}),
              ...(existant.departement ? {} : c.departement ? { departement: c.departement } : {}),
              updatedAt: new Date(),
            },
          });
          rattaches++;
        }
        await this.assurerFiche(existant.id_microsoft);
        continue;
      }

      await this.prisma.utilisateurs_cache.create({
        data: {
          id_microsoft: c.id,
          nom: c.nom || c.email.split('@')[0],
          email: c.email,
          poste: c.poste,
          departement: c.departement,
          managerId: responsable.id,
          role: null,
          updatedAt: new Date(),
        },
      });
      crees++;
      await this.assurerFiche(c.id);
    }

    if (crees || rattaches) invaliderCacheAuth();
    return { success: true, recus: collaborateurs.length, crees, rattaches };
  }

  /**
   * Crée la fiche du salarié pour la campagne active si elle n'existe pas encore
   * (même forme que la création groupée du service d'évaluations). Sans campagne
   * active, ne fait rien. Une erreur ici ne doit jamais bloquer la connexion.
   */
  private async assurerFiche(salarieId: string): Promise<void> {
    try {
      const cycle = await this.prisma.cycles_evaluation.findFirst({
        where: { statut: { in: ['ACTIF', 'EN_COURS'] } },
        orderBy: { annee: 'desc' },
        select: { id: true },
      });
      if (!cycle) return;
      const existe = await this.prisma.fiches_evaluation.findFirst({
        where: { cycleId: cycle.id, salarieId },
        select: { id: true },
      });
      if (existe) return;
      await this.prisma.fiches_evaluation.create({
        data: {
          id: 'fic-' + salarieId.substring(0, 8) + '-' + Date.now().toString(36),
          statut: 'FIXATION_OBJECTIFS',
          cycleId: cycle.id,
          salarieId,
          updatedAt: new Date(),
        },
      });
    } catch (e) {
      this.logger.warn(`Fiche non créée pour ${salarieId} : ${e instanceof Error ? e.message : e}`);
    }
  }
}
