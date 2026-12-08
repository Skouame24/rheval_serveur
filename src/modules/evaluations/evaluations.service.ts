import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { mapFicheToDto } from '../../common/fiche.mapper';
import { getSubordinateIds } from '../../common/hierarchy.helper';
import { NotificationsService } from '../notifications/notifications.service';

const FICHE_INCLUDE = {
  cycles_evaluation: true,
  utilisateurs_cache: true,
  objectifs: {
    include: {
      indicateurs: true,
      evaluations: true,
    },
  },
  competences: true,
  formations: true,
  feedbacks_360: true,
  bonus_commissions: true,
  historique_evaluation: true,
};

@Injectable()
export class EvaluationsService {
  private lastEnsureFichesTime = 0;
  private rhFichesCache: { data: any[]; timestamp: number } | null = null;
  private n1FichesCache = new Map<string, { data: any[]; timestamp: number }>();
  private n2FichesCache = new Map<string, { data: any[]; timestamp: number }>();
  private myCurrentCache = new Map<string, { data: any; timestamp: number }>();
  private ficheDetailCache = new Map<string, { data: any; timestamp: number }>();

  constructor(
    private prisma: PrismaService,
    private notificationsService: NotificationsService,
  ) {}

  public clearAllCaches() {
    this.rhFichesCache = null;
    this.n1FichesCache.clear();
    this.n2FichesCache.clear();
    this.myCurrentCache.clear();
    this.ficheDetailCache.clear();
  }

  private async getHierarchyActors(salarieId: string) {
    const salarie = await this.prisma.utilisateurs_cache.findUnique({ where: { id_microsoft: salarieId } });
    let n1 = null;
    let n2 = null;
    if (salarie?.managerId) {
      n1 = await this.prisma.utilisateurs_cache.findUnique({ where: { id_microsoft: salarie.managerId } });
      if (n1?.managerId && !this.isGeneralDirector(n1.poste)) {
        n2 = await this.prisma.utilisateurs_cache.findUnique({ where: { id_microsoft: n1.managerId } });
      }
    }
    return { salarie, n1, n2 };
  }

  private isGeneralDirector(poste?: string) {
    const normalizedPoste = (poste || '').toLowerCase();
    return (
      normalizedPoste.includes('directeur général') ||
      normalizedPoste.includes('directeur general') ||
      normalizedPoste.includes('directrice générale') ||
      normalizedPoste.includes('directrice generale') ||
      normalizedPoste.includes('pdg') ||
      normalizedPoste.includes('ceo') ||
      normalizedPoste.includes('président') ||
      normalizedPoste.includes('president') ||
      /(^|\s)dg(\s|$)/.test(normalizedPoste)
    );
  }

  private async assertDirectManager(salarieId: string, managerId?: string, toutPouvoir = false) {
    if (toutPouvoir) return; // PDG : tous les droits
    const salarie = await this.prisma.utilisateurs_cache.findUnique({
      where: { id_microsoft: salarieId },
      select: { managerId: true },
    });
    if (!managerId || salarie?.managerId !== managerId) {
      throw new ForbiddenException("Seul le responsable direct peut évaluer ce collaborateur.");
    }
  }

  private async assertSecondLevelManager(salarieId: string, evaluatorId?: string, toutPouvoir = false) {
    if (toutPouvoir) return; // PDG : tous les droits
    const salarie = await this.prisma.utilisateurs_cache.findUnique({
      where: { id_microsoft: salarieId },
      select: { managerId: true },
    });
    const manager = salarie?.managerId
      ? await this.prisma.utilisateurs_cache.findUnique({
          where: { id_microsoft: salarie.managerId },
          select: { managerId: true, poste: true },
        })
      : null;

    if (!evaluatorId || !manager || this.isGeneralDirector(manager.poste) || manager.managerId !== evaluatorId) {
      throw new ForbiddenException("Seul le supérieur hiérarchique de niveau suivant peut valider cette évaluation.");
    }
  }

  async getMyCurrent(userId?: string, userEmail?: string) {
    const cacheKey = `${userId || ''}:${userEmail || ''}`;
    const cached = this.myCurrentCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < 30_000) {
      return cached.data;
    }

    let uId = userId;
    if (userId) {
      const u = await this.prisma.utilisateurs_cache.findUnique({ where: { id_microsoft: userId } });
      if (!u && userEmail) {
        const byEmail = await this.prisma.utilisateurs_cache.findFirst({
          where: { email: { equals: userEmail, mode: 'insensitive' } },
        });
        uId = byEmail?.id_microsoft;
      }
    } else if (userEmail) {
      const user = await this.prisma.utilisateurs_cache.findFirst({
        where: { email: { equals: userEmail, mode: 'insensitive' } },
      });
      uId = user?.id_microsoft;
    }

    if (!uId) return null;

    let fiche = await this.prisma.fiches_evaluation.findFirst({
      relationLoadStrategy: 'join',
      where: { salarieId: uId },
      orderBy: { createdAt: 'desc' },
      include: FICHE_INCLUDE,
    });

    if (!fiche) {
      const user = await this.prisma.utilisateurs_cache.findFirst({
        where: {
          OR: [
            { id_microsoft: uId },
            { email: { contains: uId, mode: 'insensitive' } },
          ],
        },
      });
      if (user) {
        fiche = await this.prisma.fiches_evaluation.findFirst({
          relationLoadStrategy: 'join',
          where: { salarieId: user.id_microsoft },
          orderBy: { createdAt: 'desc' },
          include: FICHE_INCLUDE,
        });
      }
    }

    if (!fiche) return null;
    const result = mapFicheToDto(fiche);
    this.myCurrentCache.set(cacheKey, { data: result, timestamp: Date.now() });
    return result;
  }

  async getMyHistory(userId?: string, annee?: number, statut?: string, userEmail?: string) {
    let uId = userId;
    if (userId) {
      const u = await this.prisma.utilisateurs_cache.findUnique({ where: { id_microsoft: userId } });
      if (!u && userEmail) {
        const byEmail = await this.prisma.utilisateurs_cache.findFirst({
          where: { email: { equals: userEmail, mode: 'insensitive' } },
        });
        uId = byEmail?.id_microsoft;
      }
    } else if (userEmail) {
      const user = await this.prisma.utilisateurs_cache.findFirst({
        where: { email: { equals: userEmail, mode: 'insensitive' } },
      });
      uId = user?.id_microsoft;
    }

    if (!uId) return [];

    const fiches = await this.prisma.fiches_evaluation.findMany({
      where: {
        salarieId: uId,
        ...(statut ? { statut } : {}),
      },
      include: {
        cycles_evaluation: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return fiches.map((f) => ({
      id: f.id,
      annee: f.cycles_evaluation?.annee || new Date(f.createdAt).getFullYear(),
      libelle: f.cycles_evaluation?.libelle || "Évaluation Annuelle",
      note: f.noteGlobale ? Number(f.noteGlobale) : 0,
      statut: f.statut,
      dateValidation: f.updatedAt.toISOString(),
    }));
  }

  async getOne(id: string) {
    const cached = this.ficheDetailCache.get(id);
    if (cached && Date.now() - cached.timestamp < 30_000) {
      return cached.data;
    }

    let fiche = await this.prisma.fiches_evaluation.findUnique({
      relationLoadStrategy: 'join',
      where: { id },
      include: FICHE_INCLUDE,
    });

    if (!fiche) {
      fiche = await this.prisma.fiches_evaluation.findFirst({
        relationLoadStrategy: 'join',
        where: { salarieId: id },
        orderBy: { createdAt: 'desc' },
        include: FICHE_INCLUDE,
      });
    }

    if (!fiche) {
      throw new NotFoundException(`Fiche ${id} introuvable`);
    }

    const result = mapFicheToDto(fiche);
    this.ficheDetailCache.set(id, { data: result, timestamp: Date.now() });
    return result;
  }

  async signSalarie(id: string, observation: string, userId?: string) {
    return this.submitVisaSalarie(id, { accord: true, observation }, userId);
  }

  async submitVisaSalarie(id: string, dto: { accord: boolean; observation?: string }, userId?: string) {
    this.clearAllCaches();
    const existing = await this.prisma.fiches_evaluation.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException(`Fiche d'évaluation ${id} introuvable`);
    }

    const nextStatut = dto.accord === false ? 'ARBITRAGE_RH' : 'CLOTUREE';

    const updated = await this.prisma.fiches_evaluation.update({
      where: { id },
      data: {
        statut: nextStatut,
        observation: dto.observation || existing.observation,
        updatedAt: new Date(),
      },
      include: FICHE_INCLUDE,
    });

    await this.prisma.historique_evaluation.create({
      data: {
        id: 'hist-' + Date.now(),
        statutFiche: nextStatut,
        action: dto.accord === false ? 'VISA_SALARIE_DESACCORD' : 'VISA_SALARIE_ACCORD',
        commentaire: dto.observation || (dto.accord ? 'Visa Salarié accordé sans réserve' : 'Visa Salarié avec désaccord / réserves'),
        effectueParId: userId || existing.salarieId,
        ficheId: id,
        dateAction: new Date(),
      },
    });

    // Notifications automatiques
    const { salarie, n1 } = await this.getHierarchyActors(existing.salarieId);
    if (dto.accord === false) {
      const rhUsers = await this.prisma.utilisateurs_cache.findMany({
        where: { role: { in: ['DRH', 'RH'] } },
      });
      for (const rh of rhUsers) {
        this.notificationsService.createNotification({
          userId: rh.id_microsoft,
          titre: `Alerte Arbitrage : Désaccord de ${salarie?.nom || 'Collaborateur'}`,
          message: `${salarie?.nom || 'Le salarié'} a exprimé un désaccord lors du visa de son évaluation. Dossier transmis pour arbitrage DRH. Observation : "${dto.observation || 'Non précisée'}".`,
          type: 'ALERTE',
          lien: '/dashboard/pilotage-rh/arbitrages',
          ficheId: id,
        });
      }
      if (n1) {
        this.notificationsService.createNotification({
          userId: n1.id_microsoft,
          titre: `Désaccord exprimé par votre collaborateur : ${salarie?.nom || 'Salarié'}`,
          message: `${salarie?.nom || 'Votre collaborateur'} a refusé d'apposer son visa d'accord sur son évaluation. Le dossier est transmis pour arbitrage DRH.`,
          type: 'ALERTE',
          lien: '/dashboard/mon-equipe/evaluations',
          ficheId: id,
        });
      }
    } else {
      if (n1) {
        this.notificationsService.createNotification({
          userId: n1.id_microsoft,
          titre: `Évaluation signée et validée : ${salarie?.nom || 'Collaborateur'}`,
          message: `${salarie?.nom || 'Votre collaborateur'} a validé et signé son évaluation annuelle. Le dossier est officiellement clôturé.`,
          type: 'INFO',
          lien: '/dashboard/mon-equipe/evaluations',
          ficheId: id,
        });
      }
      this.notificationsService.createNotification({
        userId: existing.salarieId,
        titre: `Bilan d'évaluation clôturé avec succès`,
        message: `Votre visa électronique a été enregistré. Votre bilan officiel est archivé et consultable dans votre historique.`,
        type: 'INFO',
        lien: '/dashboard/mon-espace/historique',
        ficheId: id,
      });
    }

    return mapFicheToDto(updated);
  }

  private async getNextStatusForN2(salarieId: string, nextIfN2: string, nextIfNoN2: string) {
    const salarie = await this.prisma.utilisateurs_cache.findUnique({ where: { id_microsoft: salarieId } });
    if (!salarie?.managerId) return nextIfNoN2;
    const n1 = await this.prisma.utilisateurs_cache.findUnique({ where: { id_microsoft: salarie.managerId } });
    if (!n1?.managerId || this.isGeneralDirector(n1.poste)) return nextIfNoN2;
    return nextIfN2;
  }

  async submitObjectifsN1(
    id: string,
    dto: { objectifs: Array<{ intitule: string; description?: string; ponderation?: number }> },
    managerId?: string,
    toutPouvoir = false,
  ) {
    this.clearAllCaches();
    let existing = await this.prisma.fiches_evaluation.findUnique({ where: { id } });
    if (!existing) {
      existing = await this.prisma.fiches_evaluation.findFirst({ where: { salarieId: id }, orderBy: { createdAt: 'desc' } });
    }
    if (!existing) throw new NotFoundException(`Fiche ${id} introuvable`);

    await this.assertDirectManager(existing.salarieId, managerId, toutPouvoir);
    const ficheId = existing.id;

    if (dto.objectifs && dto.objectifs.length > 0) {
      await this.prisma.objectifs.deleteMany({ where: { ficheId } });
      await this.prisma.objectifs.createMany({
        data: dto.objectifs.map((o) => ({
          id: 'obj-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7),
          ficheId,
          intitule: o.intitule,
          description: o.description || '',
          ponderation: o.ponderation || 0,
          updatedAt: new Date(),
        })),
      });
    }

    // Étape 1 du workflow : Fixation par le N+1 -> Direction vers validation RH
    const nextStatut = 'VALIDATION_OBJECTIFS_RH';

    const updated = await this.prisma.fiches_evaluation.update({
      where: { id: ficheId },
      data: { statut: nextStatut, updatedAt: new Date() },
      include: FICHE_INCLUDE,
    });

    await this.prisma.historique_evaluation.create({
      data: {
        id: 'hist-' + Date.now(),
        statutFiche: nextStatut,
        action: 'FIXATION_OBJECTIFS_SOUMISE',
        commentaire: 'Objectifs fixés par le N+1 et transmis pour validation RH.',
        effectueParId: managerId || 'mgr-n1',
        ficheId: ficheId,
        dateAction: new Date(),
      },
    });

    // Notifications aux acteurs
    const { salarie, n1 } = await this.getHierarchyActors(existing.salarieId);
    const rhUsers = await this.prisma.utilisateurs_cache.findMany({
      where: { role: { in: ['RH', 'DRH'] } },
    });
    for (const rh of rhUsers) {
      this.notificationsService.createNotification({
        userId: rh.id_microsoft,
        titre: `Validation Objectifs requise (RH) : ${salarie?.nom || 'Collaborateur'}`,
        message: `Le manager ${n1?.nom || 'N+1'} a fixé les objectifs de ${salarie?.nom || 'votre collaborateur'}. Votre validation RH est requise.`,
        type: 'VALIDATION',
        lien: '/dashboard/pilotage-rh/evaluations',
        ficheId,
      });
    }

    return mapFicheToDto(updated);
  }

  /**
   * Étape 2 du workflow : Validation des objectifs par les RH
   * Si approuvé -> transmis au niveau hiérarchique suivant, ou au salarié s'il n'existe pas.
   * Si rejeté -> retour au N+1
   */
  async validateObjectifsRh(
    id: string,
    dto: { decision: 'APPROUVE' | 'REJETE'; observations?: string },
    rhId?: string,
  ) {
    this.clearAllCaches();
    let existing = await this.prisma.fiches_evaluation.findUnique({ where: { id } });
    if (!existing) {
      existing = await this.prisma.fiches_evaluation.findFirst({ where: { salarieId: id }, orderBy: { createdAt: 'desc' } });
    }
    if (!existing) throw new NotFoundException(`Fiche ${id} introuvable`);

    let nextStatut = 'FIXATION_OBJECTIFS';
    if (dto.decision === 'APPROUVE') {
      nextStatut = await this.getNextStatusForN2(existing.salarieId, 'VALIDATION_OBJECTIFS_N2', 'VALIDATION_OBJECTIFS_SALARIE');
    }

    const updated = await this.prisma.fiches_evaluation.update({
      where: { id: existing.id },
      data: {
        statut: nextStatut,
        observation: dto.observations || existing.observation,
        updatedAt: new Date(),
      },
      include: FICHE_INCLUDE,
    });

    await this.prisma.historique_evaluation.create({
      data: {
        id: 'hist-' + Date.now(),
        statutFiche: nextStatut,
        action: dto.decision === 'APPROUVE' ? 'VALIDATION_OBJECTIFS_RH_APPROUVE' : 'VALIDATION_OBJECTIFS_RH_REJETE',
        commentaire: dto.observations || (
          dto.decision === 'APPROUVE'
            ? nextStatut === 'VALIDATION_OBJECTIFS_N2'
              ? 'Objectifs validés par les RH. Transmis à la validation hiérarchique suivante.'
              : 'Objectifs validés par les RH. En attente de confirmation du salarié.'
            : 'Objectifs rejetés par les RH, retour au manager N+1.'
        ),
        effectueParId: rhId || 'drh',
        ficheId: existing.id,
        dateAction: new Date(),
      },
    });

    const { salarie, n1, n2 } = await this.getHierarchyActors(existing.salarieId);
    if (dto.decision === 'APPROUVE') {
      if (nextStatut === 'VALIDATION_OBJECTIFS_N2' && n2) {
        this.notificationsService.createNotification({
          userId: n2.id_microsoft,
          titre: `Validation Objectifs requise (Direction N+2) : ${salarie?.nom || 'Collaborateur'}`,
          message: `Les objectifs de ${salarie?.nom || 'votre collaborateur'} ont été validés par les RH. Votre validation de Direction N+2 est requise.`,
          type: 'VALIDATION',
          lien: '/dashboard/mon-equipe/evaluations',
          ficheId: existing.id,
        });
      } else {
        this.notificationsService.createNotification({
          userId: existing.salarieId,
          titre: `Vos objectifs annuels sont prêts : votre accord est attendu`,
          message: `Vos objectifs annuels ont été validés par les RH. Relisez-les dans « Mon évaluation » et confirmez votre accord.`,
          type: 'ACTION',
          lien: '/dashboard/mon-espace',
          ficheId: existing.id,
        });
      }
    } else {
      if (n1) {
        this.notificationsService.createNotification({
          userId: n1.id_microsoft,
          titre: `Objectifs à réviser (Retour RH) : ${salarie?.nom || 'Collaborateur'}`,
          message: `Les RH ont demandé une révision des objectifs de ${salarie?.nom || 'votre collaborateur'} : "${dto.observations || 'À corriger'}".`,
          type: 'ALERTE',
          lien: '/dashboard/mon-equipe/evaluations',
          ficheId: existing.id,
        });
      }
    }

    return mapFicheToDto(updated);
  }

  async validateObjectifsN2(
    id: string,
    dto: { decision: 'APPROUVE' | 'REJETE'; observations?: string },
    n2Id?: string,
    toutPouvoir = false,
  ) {
    this.clearAllCaches();
    let existing = await this.prisma.fiches_evaluation.findUnique({ where: { id } });
    if (!existing) {
      existing = await this.prisma.fiches_evaluation.findFirst({ where: { salarieId: id }, orderBy: { createdAt: 'desc' } });
    }
    if (!existing) throw new NotFoundException(`Fiche ${id} introuvable`);

    await this.assertSecondLevelManager(existing.salarieId, n2Id, toutPouvoir);
    const nextStatut = dto.decision === 'APPROUVE' ? 'VALIDATION_OBJECTIFS_SALARIE' : 'FIXATION_OBJECTIFS';

    const updated = await this.prisma.fiches_evaluation.update({
      where: { id: existing.id },
      data: {
        statut: nextStatut,
        observation: dto.observations || existing.observation,
        updatedAt: new Date(),
      },
      include: FICHE_INCLUDE,
    });

    await this.prisma.historique_evaluation.create({
      data: {
        id: 'hist-' + Date.now(),
        statutFiche: nextStatut,
        action: dto.decision === 'APPROUVE' ? 'VALIDATION_OBJECTIFS_N2_APPROUVE' : 'VALIDATION_OBJECTIFS_N2_REJETE',
        commentaire: dto.observations || (dto.decision === 'APPROUVE' ? 'Objectifs approuvés par la Direction. En attente de confirmation par le salarié.' : 'Objectifs rejetés par la Direction, retour au N+1'),
        effectueParId: n2Id || 'mgr-n2',
        ficheId: existing.id,
        dateAction: new Date(),
      },
    });

    // Notifications automatiques
    const { salarie, n1 } = await this.getHierarchyActors(existing.salarieId);
    if (dto.decision === 'APPROUVE') {
      this.notificationsService.createNotification({
        userId: existing.salarieId,
        titre: `Vos objectifs annuels sont prêts : votre accord est attendu`,
        message: `Vos objectifs annuels ont été validés par votre hiérarchie et les RH. Relisez-les dans « Mon évaluation » et confirmez votre accord.`,
        type: 'ACTION',
        lien: '/dashboard/mon-espace',
        ficheId: existing.id,
      });
      if (n1) {
        this.notificationsService.createNotification({
          userId: n1.id_microsoft,
          titre: `Objectifs validés par la Direction : ${salarie?.nom || 'Collaborateur'}`,
          message: `La Direction a validé les objectifs de ${salarie?.nom || 'votre collaborateur'}. Le collaborateur doit à présent confirmer la prise de connaissance de ses objectifs.`,
          type: 'INFO',
          lien: '/dashboard/mon-equipe/evaluations',
          ficheId: existing.id,
        });
      }
    } else {
      if (n1) {
        this.notificationsService.createNotification({
          userId: n1.id_microsoft,
          titre: `Révision demandée par la Direction : ${salarie?.nom || 'Collaborateur'}`,
          message: `La Direction a demandé une révision des objectifs de ${salarie?.nom || 'votre collaborateur'}. Remarque : "${dto.observations || 'À corriger'}".`,
          type: 'ALERTE',
          lien: '/dashboard/mon-equipe/evaluations',
          ficheId: existing.id,
        });
      }
    }

    return mapFicheToDto(updated);
  }

  async validateObjectifsSalarie(
    id: string,
    dto: { accord?: boolean; observation?: string },
    userId?: string
  ) {
    this.clearAllCaches();
    let existing = await this.prisma.fiches_evaluation.findUnique({ where: { id } });
    if (!existing) {
      existing = await this.prisma.fiches_evaluation.findFirst({ where: { salarieId: id }, orderBy: { createdAt: 'desc' } });
    }
    if (!existing) throw new NotFoundException(`Fiche ${id} introuvable`);

    const nextStatut = 'EVALUATION_N1';

    const updated = await this.prisma.fiches_evaluation.update({
      where: { id: existing.id },
      data: {
        statut: nextStatut,
        observation: dto.observation || existing.observation,
        updatedAt: new Date(),
      },
      include: FICHE_INCLUDE,
    });

    await this.prisma.historique_evaluation.create({
      data: {
        id: 'hist-' + Date.now(),
        statutFiche: nextStatut,
        action: 'CONFIRMATION_OBJECTIFS_SALARIE',
        commentaire: dto.observation || 'Objectifs de performance acceptés par le salarié. Phase d\'évaluation et notation Responsable ouverte.',
        effectueParId: userId || existing.salarieId,
        ficheId: existing.id,
        dateAction: new Date(),
      },
    });

    // Notifications automatiques
    const { salarie, n1 } = await this.getHierarchyActors(existing.salarieId);
    if (n1) {
      this.notificationsService.createNotification({
        userId: n1.id_microsoft,
        titre: `Objectifs confirmés : ${salarie?.nom || 'Collaborateur'}`,
        message: `${salarie?.nom || 'Le collaborateur'} a confirmé ses objectifs annuels. Vous l'évaluerez pendant la période d'évaluation de la campagne.`,
        type: 'INFO',
        lien: '/dashboard/mon-equipe/evaluations',
        ficheId: existing.id,
      });
    }

    return mapFicheToDto(updated);
  }

  async submitAutoEvaluation(
    id: string,
    dto: { notes: Array<{ objectifId: string; note: number; commentaire?: string }>; observations?: string },
    userId?: string,
  ) {
    this.clearAllCaches();
    const existing = await this.prisma.fiches_evaluation.findUnique({
      where: { id },
      include: { objectifs: true },
    });

    if (!existing) {
      throw new NotFoundException(`Fiche ${id} introuvable`);
    }

    const examinateurId = userId || existing.salarieId;

    if (dto.notes && dto.notes.length > 0) {
      for (const item of dto.notes) {
        await this.prisma.evaluations.upsert({
          where: {
            examinateurId_objectifId: {
              examinateurId,
              objectifId: item.objectifId,
            },
          },
          update: {
            note: item.note,
            observation: item.commentaire,
            updatedAt: new Date(),
          },
          create: {
            examinateurId,
            objectifId: item.objectifId,
            note: item.note,
            observation: item.commentaire,
            updatedAt: new Date(),
          },
        });
      }
    }

    const nextStatut = 'EVALUATION_N1';

    const updated = await this.prisma.fiches_evaluation.update({
      where: { id },
      data: {
        statut: nextStatut,
        observation: dto.observations || existing.observation,
        updatedAt: new Date(),
      },
      include: FICHE_INCLUDE,
    });

    await this.prisma.historique_evaluation.create({
      data: {
        id: 'hist-' + Date.now(),
        statutFiche: existing.statut,
        action: 'AUTO_EVALUATION_SOUMISE',
        commentaire: dto.observations || 'Auto-évaluation mise à jour par le collaborateur',
        effectueParId: examinateurId,
        ficheId: id,
        dateAction: new Date(),
      },
    });

    // Notifications automatiques
    const { salarie, n1 } = await this.getHierarchyActors(existing.salarieId);
    if (n1) {
      this.notificationsService.createNotification({
        userId: n1.id_microsoft,
        titre: `Auto-évaluation complétée : ${salarie?.nom || 'Collaborateur'}`,
        message: `${salarie?.nom || 'Votre collaborateur'} a renseigné son auto-évaluation annuelle. Vous pouvez désormais mener l'entretien et saisir votre notation.`,
        type: 'ACTION',
        lien: '/dashboard/mon-equipe/evaluations',
        ficheId: id,
      });
    }

    return mapFicheToDto(updated);
  }

  async submitNotesN1(
    id: string,
    dto: {
      notes: Array<{ objectifId: string; note: number; commentaire?: string; observation?: string }>;
      formations?: Array<{ id?: string; intitule?: string; formation?: string; delai?: string; priorite?: string; objectifVise?: string }>;
      observations?: string;
    },
    managerId?: string,
    toutPouvoir = false,
  ) {
    this.clearAllCaches();
    let existing = await this.prisma.fiches_evaluation.findUnique({
      where: { id },
      include: { objectifs: true },
    });

    if (!existing) {
      existing = await this.prisma.fiches_evaluation.findFirst({
        where: { salarieId: id },
        include: { objectifs: true },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (!existing) {
      throw new NotFoundException(`Fiche ${id} introuvable`);
    }

    await this.assertDirectManager(existing.salarieId, managerId, toutPouvoir);
    const ficheId = existing.id;

    // Mettre à jour les notes par objectif
    if (dto.notes && dto.notes.length > 0) {
      for (const item of dto.notes) {
        const obs = item.commentaire || item.observation || undefined;
        await this.prisma.evaluations.upsert({
          where: {
            examinateurId_objectifId: {
              examinateurId: managerId || 'mgr-n1',
              objectifId: item.objectifId,
            },
          },
          update: {
            note: item.note,
            ...(obs ? { observation: obs } : {}),
            updatedAt: new Date(),
          },
          create: {
            examinateurId: managerId || 'mgr-n1',
            objectifId: item.objectifId,
            note: item.note,
            ...(obs ? { observation: obs } : {}),
            updatedAt: new Date(),
          },
        });
      }
    }

    // Mettre à jour les formations préconisées par le N+1
    if (dto.formations !== undefined && Array.isArray(dto.formations)) {
      await this.prisma.formations.deleteMany({ where: { ficheId } });
      if (dto.formations.length > 0) {
        await this.prisma.formations.createMany({
          data: dto.formations.map((f: any) => ({
            id: f.id && !f.id.startsWith('temp-') ? f.id : 'form-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7),
            ficheId: ficheId,
            intitule: f.intitule || f.formation || '',
            delai: f.delai || '',
            priorite: f.priorite || 'MOYENNE',
            objectifVise: f.objectifVise || '',
            statut: f.statut || 'DEMANDE',
            updatedAt: new Date(),
          })),
        });
      }
    }

    // Calcul de la note globale pondérée
    let noteGlobale = existing.noteGlobale;
    if (dto.notes && dto.notes.length > 0) {
      let totalPond = 0;
      let sumPond = 0;
      for (const item of dto.notes) {
        const obj = existing.objectifs.find((o) => o.id === item.objectifId);
        const p = Number(obj?.ponderation) || 0;
        if (p > 0) {
          sumPond += Number(item.note) * p;
          totalPond += p;
        }
      }
      if (totalPond > 0) {
        noteGlobale = Number(Math.min(20, Math.max(0, sumPond / totalPond)).toFixed(2)) as any;
      } else {
        const sum = dto.notes.reduce((acc, curr) => acc + Number(curr.note), 0);
        noteGlobale = Number(Math.min(20, Math.max(0, sum / dto.notes.length)).toFixed(2)) as any;
      }
    }

    const nextStatut = await this.getNextStatusForN2(existing.salarieId, 'VALIDATION_NOTES_N2', 'ACCORD_SALARIE');

    const updated = await this.prisma.fiches_evaluation.update({
      where: { id: ficheId },
      data: {
        statut: nextStatut,
        noteGlobale: noteGlobale,
        observation: dto.observations || existing.observation,
        updatedAt: new Date(),
      },
      include: FICHE_INCLUDE,
    });

    await this.prisma.historique_evaluation.create({
      data: {
        id: 'hist-' + Date.now(),
        statutFiche: nextStatut,
        action: 'EVALUATION_N1_SOUMISE',
        commentaire: dto.observations || 'Évaluation N+1 validée et transmise',
        effectueParId: managerId || 'mgr-n1',
        ficheId: ficheId,
        dateAction: new Date(),
      },
    });

    // Notifications automatiques
    const { salarie, n1, n2 } = await this.getHierarchyActors(existing.salarieId);
    if (nextStatut === 'VALIDATION_NOTES_N2' && n2) {
      this.notificationsService.createNotification({
        userId: n2.id_microsoft,
        titre: `Validation Évaluation requise : ${salarie?.nom || 'Collaborateur'}`,
        message: `Le manager ${n1?.nom || 'N+1'} a complété l'évaluation et les notes de ${salarie?.nom || 'votre collaborateur'}. Votre validation de Direction est requise.`,
        type: 'VALIDATION',
        lien: '/dashboard/mon-equipe/evaluations',
        ficheId,
      });
      this.notificationsService.createNotification({
        userId: existing.salarieId,
        titre: `Évaluation transmise pour validation Direction`,
        message: `Votre manager ${n1?.nom || 'N+1'} a finalisé votre évaluation. Elle est en cours de validation par la Direction.`,
        type: 'INFO',
        lien: '/dashboard/mon-espace',
        ficheId,
      });
    } else {
      this.notificationsService.createNotification({
        userId: existing.salarieId,
        titre: `Votre évaluation annuelle est prête pour visa`,
        message: `Votre manager ${n1?.nom || 'N+1'} a complété votre évaluation annuelle. Veuillez vous connecter pour consulter vos notes et apposer votre visa.`,
        type: 'ACTION',
        lien: '/dashboard/mon-espace',
        ficheId,
      });
    }

    return mapFicheToDto(updated);
  }

  async submitNotesN2(
    id: string,
    dto: {
      notes?: Array<{ objectifId: string; note: number; commentaire?: string }>;
      observations?: string;
      decision?: 'APPROUVE' | 'REJETE';
    },
    n2Id?: string,
    toutPouvoir = false,
  ) {
    // Le manager N+1 seul évalue. Le N+2 examine et valide ou rejette sans saisir de notes alternatives.
    return this.validateNotesN2(
      id,
      {
        observations: dto.observations,
        decision: dto.decision || 'APPROUVE',
      },
      n2Id,
      toutPouvoir,
    );
  }

  async validateNotesN2(
    id: string,
    dto: {
      observations?: string;
      decision: 'APPROUVE' | 'REJETE';
    },
    n2Id?: string,
    toutPouvoir = false,
  ) {
    this.clearAllCaches();
    let existing = await this.prisma.fiches_evaluation.findUnique({
      where: { id },
    });

    if (!existing) {
      existing = await this.prisma.fiches_evaluation.findFirst({
        where: { salarieId: id },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (!existing) {
      throw new NotFoundException(`Fiche ${id} introuvable`);
    }

    await this.assertSecondLevelManager(existing.salarieId, n2Id, toutPouvoir);
    const examinateurId = n2Id || 'drh-id-1234';

    const nextStatut = dto.decision === 'REJETE' ? 'EVALUATION_N1' : 'ACCORD_SALARIE';

    const updated = await this.prisma.fiches_evaluation.update({
      where: { id: existing.id },
      data: {
        statut: nextStatut,
        observation: existing.observation, // Conserver le commentaire N+1 intact
        updatedAt: new Date(),
      },
      include: FICHE_INCLUDE,
    });

    await this.prisma.historique_evaluation.create({
      data: {
        id: 'hist-' + Date.now(),
        statutFiche: nextStatut,
        action: dto.decision === 'REJETE' ? 'VALIDATION_NOTES_N2_REJETE' : 'VALIDATION_NOTES_N2_APPROUVE',
        commentaire: dto.observations || (dto.decision === 'REJETE' ? "Notes rejetées par le N+2" : 'Notes validées par le N+2'),
        effectueParId: examinateurId,
        ficheId: existing.id,
        dateAction: new Date(),
      },
    });

    // Notifications automatiques
    const { salarie, n1 } = await this.getHierarchyActors(existing.salarieId);
    if (dto.decision === 'APPROUVE') {
      this.notificationsService.createNotification({
        userId: existing.salarieId,
        titre: `Évaluation validée par la Direction : Visa requis`,
        message: `La Direction a validé votre évaluation annuelle. Veuillez prendre connaissance de vos notes et apposer votre visa.`,
        type: 'ACTION',
        lien: '/dashboard/mon-espace',
        ficheId: existing.id,
      });
      if (n1) {
        this.notificationsService.createNotification({
          userId: n1.id_microsoft,
          titre: `Évaluation validée par le N+2 : ${salarie?.nom || 'Collaborateur'}`,
          message: `La Direction a validé l'évaluation de ${salarie?.nom || 'votre collaborateur'}. Le dossier est transmis au salarié pour accord et visa.`,
          type: 'INFO',
          lien: '/dashboard/mon-equipe/evaluations',
          ficheId: existing.id,
        });
      }
    } else {
      if (n1) {
        this.notificationsService.createNotification({
          userId: n1.id_microsoft,
          titre: `Évaluation retournée par la Direction : ${salarie?.nom || 'Collaborateur'}`,
          message: `La Direction a demandé une révision de l'évaluation de ${salarie?.nom || 'votre collaborateur'}. Remarque : "${dto.observations || 'À corriger'}".`,
          type: 'ALERTE',
          lien: '/dashboard/mon-equipe/evaluations',
          ficheId: existing.id,
        });
      }
    }

    return mapFicheToDto(updated);
  }

  async validerParRh(
    id: string,
    dto: { statut?: 'VALIDE' | 'CLOTURE' | 'ARBITRAGE'; commentaire?: string; noteFinale?: number },
    rhId?: string,
  ) {
    this.clearAllCaches();
    let existing = await this.prisma.fiches_evaluation.findUnique({
      where: { id },
    });

    if (!existing) {
      existing = await this.prisma.fiches_evaluation.findFirst({
        where: { salarieId: id },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (!existing) {
      throw new NotFoundException(`Fiche ${id} introuvable`);
    }

    const targetStatut = dto.statut || 'VALIDE';

    const updated = await this.prisma.fiches_evaluation.update({
      where: { id: existing.id },
      data: {
        statut: targetStatut,
        noteGlobale: dto.noteFinale !== undefined ? (dto.noteFinale as any) : existing.noteGlobale,
        observation: dto.commentaire || existing.observation,
        updatedAt: new Date(),
      },
      include: FICHE_INCLUDE,
    });

    await this.prisma.historique_evaluation.create({
      data: {
        id: 'hist-' + Date.now(),
        statutFiche: targetStatut,
        action: targetStatut === 'ARBITRAGE' ? 'ARBITRAGE_RH' : 'VALIDATION_FINALE_DRH',
        commentaire: dto.commentaire || 'Validation finale et clôture de la fiche d\'évaluation par la Direction RH',
        effectueParId: rhId || 'drh-id-1234',
        ficheId: existing.id,
        dateAction: new Date(),
      },
    });

    // Notifications automatiques
    const { salarie, n1 } = await this.getHierarchyActors(existing.salarieId);
    if (targetStatut === 'ARBITRAGE') {
      this.notificationsService.createNotification({
        userId: existing.salarieId,
        titre: `Arbitrage RH en cours`,
        message: `La Direction des Ressources Humaines a pris en charge l'arbitrage de votre évaluation annuelle.`,
        type: 'INFO',
        lien: '/dashboard/mon-espace',
        ficheId: existing.id,
      });
      if (n1) {
        this.notificationsService.createNotification({
          userId: n1.id_microsoft,
          titre: `Arbitrage RH en cours : ${salarie?.nom || 'Collaborateur'}`,
          message: `La Direction des Ressources Humaines effectue actuellement l'arbitrage sur l'évaluation de ${salarie?.nom || 'votre collaborateur'}.`,
          type: 'INFO',
          lien: '/dashboard/mon-equipe/evaluations',
          ficheId: existing.id,
        });
      }
    } else {
      this.notificationsService.createNotification({
        userId: existing.salarieId,
        titre: `Évaluation clôturée par la DRH`,
        message: `Votre dossier d'évaluation annuelle a été officiellement validé et clôturé par la Direction des Ressources Humaines.`,
        type: 'INFO',
        lien: '/dashboard/mon-espace',
        ficheId: existing.id,
      });
      if (n1) {
        this.notificationsService.createNotification({
          userId: n1.id_microsoft,
          titre: `Dossier clôturé par la DRH : ${salarie?.nom || 'Collaborateur'}`,
          message: `Le dossier d'évaluation de ${salarie?.nom || 'votre collaborateur'} a été définitivement validé et clôturé par la Direction des Ressources Humaines.`,
          type: 'INFO',
          lien: '/dashboard/mon-equipe/evaluations',
          ficheId: existing.id,
        });
      }
    }

    return mapFicheToDto(updated);
  }

  private async ensureFichesForActiveCycle() {
    try {
      // Throttle : exécuter au maximum une fois toutes les 10 minutes (évite la tempête de requêtes)
      if (Date.now() - this.lastEnsureFichesTime < 10 * 60 * 1000) {
        return;
      }

      const cycle = await this.prisma.cycles_evaluation.findFirst({
        where: { statut: { in: ['ACTIF', 'EN_COURS'] } },
        orderBy: { annee: 'desc' },
        select: { id: true },
      });
      if (!cycle) return;

      const [subordinates, existingFiches] = await Promise.all([
        this.prisma.utilisateurs_cache.findMany({
          where: { managerId: { not: null } },
          select: { id_microsoft: true },
        }),
        this.prisma.fiches_evaluation.findMany({
          where: { cycleId: cycle.id },
          select: { salarieId: true },
        }),
      ]);

      const existingSet = new Set(existingFiches.map((f) => f.salarieId));
      const missing = subordinates.filter((s) => !existingSet.has(s.id_microsoft));

      if (missing.length > 0) {
        await this.prisma.fiches_evaluation.createMany({
          data: missing.map((sub, idx) => ({
            id: 'fic-' + sub.id_microsoft.substring(0, 8) + '-' + (Date.now() + idx).toString(36),
            statut: 'FIXATION_OBJECTIFS',
            cycleId: cycle.id,
            salarieId: sub.id_microsoft,
            updatedAt: new Date(),
          })),
          skipDuplicates: true,
        });
      }
      this.lastEnsureFichesTime = Date.now();
    } catch (e) {
      // Ignorer silencieusement si la synchronisation échoue
    }
  }

  async getAllForRh() {
    if (this.rhFichesCache && Date.now() - this.rhFichesCache.timestamp < 30 * 1000) {
      return this.rhFichesCache.data;
    }

    await this.ensureFichesForActiveCycle();
    const fiches = await this.prisma.fiches_evaluation.findMany({
      relationLoadStrategy: 'join',
      include: FICHE_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });

    const data = fiches.map(mapFicheToDto);
    this.rhFichesCache = { data, timestamp: Date.now() };
    return data;
  }

  async getN2TeamEvaluations(n2Id?: string, userEmail?: string) {
    const cacheKey = `${n2Id || ''}:${userEmail || ''}`;
    const cached = this.n2FichesCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < 30_000) {
      return cached.data;
    }

    await this.ensureFichesForActiveCycle();
    let director = null;
    if (n2Id) {
      director = await this.prisma.utilisateurs_cache.findUnique({
        where: { id_microsoft: n2Id },
      });
    }
    if (!director && userEmail) {
      director = await this.prisma.utilisateurs_cache.findFirst({
        where: { email: { equals: userEmail, mode: 'insensitive' } },
      });
    }
    const directorId = director?.id_microsoft;
    if (!directorId) return [];

    // Tout N+2, y compris le PDG, est limité aux personnes de son arbre hiérarchique.
    const subordinateIds = (await getSubordinateIds(this.prisma, directorId)).filter(
      (subordinateId) => subordinateId !== directorId,
    );
    if (subordinateIds.length === 0) {
      this.n2FichesCache.set(cacheKey, { data: [], timestamp: Date.now() });
      return [];
    }

    const fiches = await this.prisma.fiches_evaluation.findMany({
      relationLoadStrategy: 'join',
      where: { salarieId: { in: subordinateIds } },
      include: FICHE_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
    const result = fiches.map(mapFicheToDto);
    this.n2FichesCache.set(cacheKey, { data: result, timestamp: Date.now() });
    return result;
  }

  async getN1TeamEvaluations(managerId?: string, userEmail?: string) {
    const cacheKey = `${managerId || ''}:${userEmail || ''}`;
    const cached = this.n1FichesCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < 30_000) {
      return cached.data;
    }

    await this.ensureFichesForActiveCycle();

    let mgr = null;
    if (managerId) {
      mgr = await this.prisma.utilisateurs_cache.findUnique({
        where: { id_microsoft: managerId },
      });
    }
    if (!mgr && userEmail) {
      mgr = await this.prisma.utilisateurs_cache.findFirst({
        where: { email: { equals: userEmail, mode: 'insensitive' } },
      });
    }
    const mgrId = mgr?.id_microsoft;

    let directSubordinateIds: string[] = [];
    if (mgrId) {
      const directSubs = await this.prisma.utilisateurs_cache.findMany({
        where: { managerId: mgrId },
        select: { id_microsoft: true },
      });
      directSubordinateIds = directSubs.map((s) => s.id_microsoft);
    }

    let fiches: any[] = [];
    if (directSubordinateIds.length > 0) {
      fiches = await this.prisma.fiches_evaluation.findMany({
        relationLoadStrategy: 'join',
        where: { salarieId: { in: directSubordinateIds } },
        include: FICHE_INCLUDE,
        orderBy: { createdAt: 'desc' },
      });
    }

    const result = fiches.map(mapFicheToDto);
    this.n1FichesCache.set(cacheKey, { data: result, timestamp: Date.now() });
    return result;
  }

  async addFormation(ficheId: string, dto: { intitule: string; delai?: string; priorite?: string; objectifVise?: string }) {
    this.clearAllCaches();
    let existing = await this.prisma.fiches_evaluation.findUnique({ where: { id: ficheId } });
    if (!existing) {
      existing = await this.prisma.fiches_evaluation.findFirst({ where: { salarieId: ficheId }, orderBy: { createdAt: 'desc' } });
    }
    if (!existing) {
      throw new NotFoundException(`Fiche ${ficheId} introuvable`);
    }

    const created = await this.prisma.formations.create({
      data: {
        id: 'form-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7),
        ficheId: existing.id,
        intitule: dto.intitule,
        delai: dto.delai || '',
        priorite: dto.priorite || 'MOYENNE',
        objectifVise: dto.objectifVise || '',
        statut: 'DEMANDE',
        updatedAt: new Date(),
      },
    });

    return created;
  }

  async deleteFormation(ficheId: string, formationId: string) {
    this.clearAllCaches();
    await this.prisma.formations.deleteMany({
      where: { id: formationId },
    });
    return { success: true };
  }
}
