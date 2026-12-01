import { Controller, Post, Body, ForbiddenException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { UtilisateurCourant } from '../../common/auth/auth.decorators';
import type { UtilisateurAuth } from '../../common/auth/auth.constants';

/**
 * L'authentification se fait par le SSO Microsoft côté portail.
 * Les anciennes routes /auth/login (sans mot de passe) et /auth/azure-ad
 * (qui renvoyait le premier compte venu) ont été supprimées.
 */
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  /** Synchronise le profil Microsoft de l'utilisateur CONNECTÉ (identité issue du jeton) */
  @Post('sync-session')
  async syncSession(@Body() body: any, @UtilisateurCourant() utilisateur: UtilisateurAuth) {
    return this.authService.syncSession(body ?? {}, utilisateur);
  }

  /**
   * Collaborateurs directs de l'utilisateur CONNECTÉ, lus par le portail dans
   * Microsoft 365 (/me/directReports) : l'équipe existe dès la connexion du
   * responsable, sans attendre que chaque collaborateur se connecte.
   */
  @Post('sync-equipe')
  async syncEquipe(@Body() body: any, @UtilisateurCourant() utilisateur: UtilisateurAuth) {
    // Sinon n'importe qui pourrait se déclarer responsable d'un collègue depuis son navigateur
    if (utilisateur.canal !== 'serveur') {
      throw new ForbiddenException('Route réservée au serveur du portail');
    }
    // Hiérarchie au-dessus (N+1, N+2…) puis équipe en dessous
    const hierarchie = await this.authService.synchroniserHierarchie(body?.chaine, utilisateur);
    const equipe = await this.authService.synchroniserEquipe(body?.collaborateurs, utilisateur);
    return { ...equipe, hierarchie };
  }
}
