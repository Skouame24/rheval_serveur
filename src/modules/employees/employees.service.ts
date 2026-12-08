import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { mapUserToDto } from '../../common/user.mapper';

@Injectable()
export class EmployeesService {
  private userProfileCache = new Map<string, { data: any; timestamp: number }>();

  constructor(private prisma: PrismaService) {}

  clearCache(key?: string) {
    if (key) {
      this.userProfileCache.delete(key);
    } else {
      this.userProfileCache.clear();
    }
  }

  async getMe(userId?: string, userEmail?: string) {
    const cacheKey = `${userId || ''}:${userEmail || ''}`;
    const cached = this.userProfileCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < 45_000) {
      return cached.data;
    }

    let user = null;
    if (userId) {
      user = await this.prisma.utilisateurs_cache.findUnique({
        where: { id_microsoft: userId },
      });
    }

    if (!user && userEmail) {
      user = await this.prisma.utilisateurs_cache.findFirst({
        where: { email: { equals: userEmail, mode: 'insensitive' } },
      });
    }

    if (!user) {
      throw new NotFoundException('Utilisateur non synchronisé en base de données');
    }

    const { n1User, n2User, drhUser } = await this.resolveHierarchy(user);

    const teamCount = await this.prisma.utilisateurs_cache.count({
      where: { managerId: user.id_microsoft },
    });

    const dto = mapUserToDto(user, n1User, n2User, drhUser);
    const result = {
      ...dto,
      hasTeam: teamCount > 0,
      teamCount,
    };

    this.userProfileCache.set(cacheKey, { data: result, timestamp: Date.now() });
    return result;
  }

  async updateMe(userId?: string, userEmail?: string, data?: { telephone?: string }) {
    this.userProfileCache.clear();
    let user = null;
    if (userId) {
      user = await this.prisma.utilisateurs_cache.findUnique({
        where: { id_microsoft: userId },
      });
    }

    if (!user && userEmail) {
      user = await this.prisma.utilisateurs_cache.findFirst({
        where: { email: { equals: userEmail, mode: 'insensitive' } },
      });
    }

    if (!user) {
      throw new NotFoundException('Utilisateur non trouvé');
    }

    const updated = await this.prisma.utilisateurs_cache.update({
      where: { id_microsoft: user.id_microsoft },
      data: {
        telephone: data?.telephone !== undefined ? data.telephone : user.telephone,
      },
    });

    return this.getMe(updated.id_microsoft, updated.email);
  }

  async getById(id: string) {
    const user = await this.prisma.utilisateurs_cache.findUnique({
      where: { id_microsoft: id },
    });

    if (!user) {
      throw new NotFoundException(`Utilisateur ${id} introuvable`);
    }

    const { n1User, n2User, drhUser } = await this.resolveHierarchy(user);

    return mapUserToDto(user, n1User, n2User, drhUser);
  }

  private async resolveHierarchy(user: any): Promise<{ n1User: any; n2User: any; drhUser: any }> {
    let n1User = null;
    let n2User = null;

    if (user.managerId) {
      n1User = await this.prisma.utilisateurs_cache.findUnique({
        where: { id_microsoft: user.managerId },
      });

      if (n1User?.managerId) {
        n2User = await this.prisma.utilisateurs_cache.findUnique({
          where: { id_microsoft: n1User.managerId },
        });
      }
    }

    const drhUser = await this.prisma.utilisateurs_cache.findFirst({
      where: { role: 'DRH' },
    });

    return { n1User, n2User, drhUser };
  }

  async getMyTeam(managerId?: string, userEmail?: string) {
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
    if (!mgrId) return [];

    const team = await this.prisma.utilisateurs_cache.findMany({
      where: { managerId: mgrId },
    });

    return team.map((u) => mapUserToDto(u));
  }

  async getN2Subordinates(n2Id?: string, userEmail?: string) {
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

    // N-1 directs sous ce N-2
    const n1Team = await this.prisma.utilisateurs_cache.findMany({
      where: { managerId: directorId },
    });
    const n1Ids = n1Team.map((u) => u.id_microsoft);

    // Tous les collaborateurs directs et sous les N-1
    const allSubordinates = await this.prisma.utilisateurs_cache.findMany({
      where: {
        OR: [
          { managerId: directorId },
          { managerId: { in: n1Ids } },
        ],
      },
    });

    return allSubordinates.map((u) => mapUserToDto(u));
  }

  async getAllUsers() {
    const users = await this.prisma.utilisateurs_cache.findMany();
    return users.map((u) => mapUserToDto(u));
  }

  /**
   * Import complet de l'annuaire Microsoft 365 (Entra ID) : tous les comptes
   * actifs avec leur poste, service et manager, enregistrés même s'ils ne se sont
   * jamais connectés. Les nouveaux comptes sont créés sans rôle (fixé à la
   * première connexion) ; le rôle d'un compte existant n'est jamais modifié.
   * Nécessite la permission d'application Microsoft Graph « User.Read.All »
   * (consentement administrateur) sur l'application AZURE_AD_CLIENT_ID.
   */
  async syncEntraDirectory() {
    const tenantId = process.env.AZURE_AD_TENANT_ID;
    const clientId = process.env.AZURE_AD_CLIENT_ID;
    const clientSecret = process.env.AZURE_AD_CLIENT_SECRET;
    if (!tenantId || !clientId || !clientSecret) {
      throw new BadRequestException(
        "Synchronisation impossible : AZURE_AD_TENANT_ID, AZURE_AD_CLIENT_ID et AZURE_AD_CLIENT_SECRET doivent être configurés sur l'API.",
      );
    }

    const jeton = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        scope: 'https://graph.microsoft.com/.default',
        grant_type: 'client_credentials',
      }),
    });
    if (!jeton.ok) {
      throw new BadRequestException(`Connexion à Microsoft refusée (${jeton.status}) : vérifiez l'identifiant et le secret de l'application Azure.`);
    }
    const { access_token } = (await jeton.json()) as { access_token: string };

    type CompteGraph = {
      id: string;
      displayName?: string;
      mail?: string;
      userPrincipalName?: string;
      jobTitle?: string;
      department?: string;
      accountEnabled?: boolean;
      userType?: string;
      manager?: { id?: string } | null;
    };
    const comptes: CompteGraph[] = [];
    let url: string | null =
      'https://graph.microsoft.com/v1.0/users?$select=id,displayName,mail,userPrincipalName,jobTitle,department,accountEnabled,userType&$expand=manager($select=id)&$top=999';
    for (let page = 0; url && page < 20; page++) {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${access_token}` } });
      if (res.status === 403) {
        throw new BadRequestException(
          "Microsoft refuse la lecture de l'annuaire : ajoutez la permission d'application « User.Read.All » à l'application Azure et accordez le consentement administrateur.",
        );
      }
      if (!res.ok) throw new BadRequestException(`Lecture de l'annuaire Microsoft impossible (${res.status}).`);
      const data = (await res.json()) as { value?: CompteGraph[]; '@odata.nextLink'?: string };
      comptes.push(...(data.value ?? []));
      url = data['@odata.nextLink'] ?? null;
    }

    // Personnel uniquement : comptes actifs, membres de l'organisation, avec une adresse
    const personnel = comptes
      .map((c) => ({ ...c, email: (c.mail || c.userPrincipalName || '').toLowerCase() }))
      .filter((c) => c.accountEnabled !== false && c.userType !== 'Guest' && c.email.includes('@') && !c.email.includes('#ext#'));

    let crees = 0;
    let misAJour = 0;
    for (const c of personnel) {
      const existant =
        (await this.prisma.utilisateurs_cache.findUnique({ where: { id_microsoft: c.id } })) ??
        (await this.prisma.utilisateurs_cache.findFirst({ where: { email: { equals: c.email, mode: 'insensitive' } } }));
      const donnees = {
        nom: c.displayName || c.email.split('@')[0],
        email: c.email,
        poste: c.jobTitle ?? null,
        departement: c.department ?? null,
        managerId: c.manager?.id ?? null,
        updatedAt: new Date(),
      };
      if (existant) {
        await this.prisma.utilisateurs_cache.update({ where: { id_microsoft: existant.id_microsoft }, data: donnees });
        misAJour++;
      } else {
        await this.prisma.utilisateurs_cache.create({ data: { id_microsoft: c.id, role: null, ...donnees } });
        crees++;
      }
    }

    return {
      syncedCount: personnel.length,
      crees,
      misAJour,
      ignores: comptes.length - personnel.length,
      message: `Annuaire Microsoft synchronisé : ${crees} compte(s) créé(s), ${misAJour} mis à jour.`,
      users: [],
    };
  }
}
