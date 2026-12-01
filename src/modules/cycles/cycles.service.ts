import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

@Injectable()
export class CyclesService {
  private activeCycleCache: { data: any; timestamp: number } | null = null;

  constructor(
    private prisma: PrismaService,
    private notificationsService: NotificationsService,
  ) {}

  clearCache() {
    this.activeCycleCache = null;
  }

  async getAll() {
    const list = await this.prisma.cycles_evaluation.findMany({
      orderBy: { annee: 'desc' },
      select: {
        id: true,
        libelle: true,
        annee: true,
        typeCycle: true,
        statut: true,
        dateOuverture: true,
        dateFermeture: true,
        dateDebutFixation: true,
        dateFinFixation: true,
        dateDebutEval: true,
        dateFinEval: true,
        creeParUserId: true,
        updatedAt: true,
      },
    });
    return list.map((c) => ({
      ...c,
      dateDebut: c.dateOuverture ? c.dateOuverture.toISOString().split('T')[0] : null,
      dateFin: c.dateFermeture ? c.dateFermeture.toISOString().split('T')[0] : null,
    }));
  }

  async getActif() {
    if (this.activeCycleCache && Date.now() - this.activeCycleCache.timestamp < 60_000) {
      return this.activeCycleCache.data;
    }

    const cycle = await this.prisma.cycles_evaluation.findFirst({
      where: { statut: { in: ['ACTIF', 'EN_COURS'] } },
      select: {
        id: true,
        libelle: true,
        annee: true,
        typeCycle: true,
        statut: true,
        dateOuverture: true,
        dateFermeture: true,
        dateDebutFixation: true,
        dateFinFixation: true,
        dateDebutEval: true,
        dateFinEval: true,
        creeParUserId: true,
        updatedAt: true,
      },
    });

    if (!cycle) return null;

    const result = {
      ...cycle,
      dateDebut: cycle.dateOuverture ? cycle.dateOuverture.toISOString().split('T')[0] : null,
      dateFin: cycle.dateFermeture ? cycle.dateFermeture.toISOString().split('T')[0] : null,
    };

    this.activeCycleCache = { data: result, timestamp: Date.now() };
    return result;
  }

  async create(data: {
    annee: number;
    libelle: string;
    dateDebut: string;
    dateFin: string;
    dateDebutFixation?: string;
    dateFinFixation?: string;
    dateDebutEval?: string;
    dateFinEval?: string;
    creeParUserId?: string;
  }) {
    // Vérifier si un cycle actif existe déjà
    const existingActive = await this.prisma.cycles_evaluation.findFirst({
      where: { statut: { in: ['ACTIF', 'EN_COURS'] } },
    });
    if (existingActive) {
      throw new BadRequestException(
        `Un cycle d'évaluation est déjà actif : "${existingActive.libelle}" (${existingActive.annee}). Veuillez le clôturer avant d'en ouvrir un nouveau.`,
      );
    }

    // Résoudre l'utilisateur créateur en vérifiant son existence réelle en DB
    let creatorId: string | null = null;
    if (data.creeParUserId) {
      const userExists = await this.prisma.utilisateurs_cache.findUnique({
        where: { id_microsoft: data.creeParUserId },
      });
      if (userExists) {
        creatorId = userExists.id_microsoft;
      }
    }

    if (!creatorId) {
      const admin = await this.prisma.utilisateurs_cache.findFirst({
        where: { role: { in: ['DRH', 'RH', 'ADMIN'] } },
      });
      creatorId = admin?.id_microsoft || null;
    }

    if (!creatorId) {
      const anyUser = await this.prisma.utilisateurs_cache.findFirst();
      creatorId = anyUser?.id_microsoft || null;
    }

    const cycleId = 'cyc-' + Date.now();

    const created = await this.prisma.cycles_evaluation.create({
      data: {
        id: cycleId,
        libelle: data.libelle,
        annee: Number(data.annee),
        typeCycle: 'ANNUEL',
        dateOuverture: new Date(data.dateDebut),
        dateFermeture: new Date(data.dateFin),
        dateDebutFixation: data.dateDebutFixation ? new Date(data.dateDebutFixation) : null,
        dateFinFixation: data.dateFinFixation ? new Date(data.dateFinFixation) : null,
        dateDebutEval: data.dateDebutEval ? new Date(data.dateDebutEval) : null,
        dateFinEval: data.dateFinEval ? new Date(data.dateFinEval) : null,
        statut: 'ACTIF',
        creeParUserId: creatorId,
        updatedAt: new Date(),
      },
    });

    // Ouverture : fiches créées pour tous les salariés évalués, puis annonce
    // ciblée (chacun reçoit ce qui le concerne, une seule notification).
    try {
      const comptes = await this.prisma.utilisateurs_cache.findMany({
        select: { id_microsoft: true, role: true, managerId: true },
      });
      const responsables = new Set(comptes.map((c) => c.managerId).filter((m): m is string => !!m));

      // Toute personne qui a un responsable est évaluée dans cette campagne
      const evalues = comptes.filter((c) => c.managerId);
      if (evalues.length > 0) {
        await this.prisma.fiches_evaluation.createMany({
          data: evalues.map((c, i) => ({
            id: 'fic-' + c.id_microsoft.substring(0, 8) + '-' + (Date.now() + i).toString(36),
            statut: 'FIXATION_OBJECTIFS',
            cycleId: created.id,
            salarieId: c.id_microsoft,
            updatedAt: new Date(),
          })),
          skipDuplicates: true,
        });
      }

      const finFixation = created.dateFinFixation
        ? ` avant le ${created.dateFinFixation.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })}`
        : '';

      for (const c of comptes) {
        if (responsables.has(c.id_microsoft)) {
          // Responsable (N+1, directeur, DG…) : c'est à lui d'agir
          this.notificationsService.createNotification({
            userId: c.id_microsoft,
            titre: `Campagne ${created.annee} ouverte : fixez les objectifs de votre équipe`,
            message: `La Direction des Ressources Humaines a ouvert la « ${created.libelle} ». Vous pouvez dès maintenant fixer les objectifs de vos collaborateurs directs${finFixation}.`,
            type: 'ACTION',
            lien: '/dashboard/mon-equipe/evaluations',
          });
        } else if (c.role === 'RH' || c.role === 'DRH') {
          this.notificationsService.createNotification({
            userId: c.id_microsoft,
            titre: `Campagne ${created.annee} ouverte`,
            message: `La « ${created.libelle} » est ouverte. Les objectifs transmis par les managers arriveront dans « Toutes les évaluations » pour validation RH.`,
            type: 'INFO',
            lien: '/dashboard/pilotage-rh',
          });
        } else if (c.managerId) {
          // Salarié : rien à faire pour l'instant
          this.notificationsService.createNotification({
            userId: c.id_microsoft,
            titre: `Campagne ${created.annee} ouverte`,
            message: `La « ${created.libelle} » est ouverte. Votre responsable va fixer vos objectifs de l'année : vous serez prévenu dès qu'ils seront prêts pour votre accord.`,
            type: 'INFO',
            lien: '/dashboard/mon-espace',
          });
        }
        // Sommet sans responsable ni équipe : non concerné
      }
    } catch (e) {
      // Ne pas bloquer l'ouverture de la campagne
    }

    this.clearCache();
    return created;
  }

  async cloturer(id: string) {
    this.clearCache();
    const existing = await this.prisma.cycles_evaluation.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException(`Cycle ${id} introuvable`);
    }

    return this.prisma.cycles_evaluation.update({
      where: { id },
      data: {
        statut: 'CLOTURE',
        updatedAt: new Date(),
      },
    });
  }
}
