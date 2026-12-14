// ============================================================
// prisma/demo/roles-demo.ts
// DÉMONSTRATION UNIQUEMENT : attribue aux comptes fictifs leurs rôles
// financiers lus dans comptes-demo.json, pour jouer les parcours en
// changeant de profil :
//   - Caisse  (rolesCaisse) : Trésorier, DFC, Caissier, Comptable ;
//   - Achats  (rolesAchats) : Service Achats, Finance.
//
// N'efface rien : ajoute seulement les rôles manquants (sans doublon).
// Refuse de s'exécuter sur une base de production.
//
//   npm run demo:roles -- --confirmer
// ============================================================

import 'dotenv/config';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient as PrismaAchatsClient } from '@prisma-achats/client';
import { PrismaClient as PrismaCaisseClient } from '@prisma-caisse/client';

/** Hôtes Neon de production : Évaluations / Demandes / Caisse, et le projet Achats */
const BASES_PRODUCTION = ['ep-withered-mountain', 'ep-sweet-smoke', 'ep-falling-fog'];

interface CompteDemo {
  cle: string;
  id: string;
  prenom: string;
  nom: string;
  rolesCaisse?: string[];
  rolesAchats?: string[];
}

function arreter(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

/** Vérifie l'URL (présente, bon schéma, pas la production) et rend son hôte */
function controler(variable: string, schema: string): string {
  const url = process.env[variable];
  if (!url) arreter(`${variable} absente.`);
  if (!new RegExp(`[?&]schema=${schema}(&|$)`).test(url)) arreter(`${variable} doit viser le schéma ${schema}.`);
  const hote = new URL(url).hostname;
  if (BASES_PRODUCTION.some((p) => hote.startsWith(p))) arreter(`${hote} est une base de PRODUCTION. Ce script ne sert qu'à la démo.`);
  return hote;
}

async function main() {
  if (!process.argv.includes('--confirmer')) arreter('Ajoutez --confirmer pour attribuer les rôles de démonstration.');
  const hoteCaisse = controler('DATABASE_CAISSE_URL', 'caisse');
  const hoteAchats = controler('DATABASE_ACHATS_URL', 'achats');

  const comptes = (JSON.parse(readFileSync(join(__dirname, 'comptes-demo.json'), 'utf-8')) as { comptes: CompteDemo[] }).comptes;
  const caisse = new PrismaCaisseClient();
  const achats = new PrismaAchatsClient();
  try {
    console.log(`Caisse — base de démo : ${hoteCaisse}`);
    for (const c of comptes) {
      for (const role of c.rolesCaisse ?? []) {
        const userNom = `${c.prenom} ${c.nom}`;
        await caisse.habilitations_caisse.upsert({
          where: { userId_role: { userId: c.id, role } },
          update: { actif: true, userNom },
          create: { userId: c.id, userNom, role },
        });
        console.log(`✓ ${role.padEnd(10)} ${userNom}`);
      }
    }

    console.log(`\nAchats — base de démo : ${hoteAchats}`);
    for (const c of comptes) {
      for (const role of c.rolesAchats ?? []) {
        const userNom = `${c.prenom} ${c.nom}`;
        await achats.habilitations.upsert({
          where: { userId_role: { userId: c.id, role } },
          update: { actif: true, userNom },
          create: { userId: c.id, userNom, role },
        });
        console.log(`✓ ${role.padEnd(10)} ${userNom}`);
      }
    }
    console.log('\nRôles automatiques : Directeur Général → Direction (Caisse et Achats) ; RH et DRH → Ressources humaines ; Administrateur → Administration.');
  } finally {
    await caisse.$disconnect();
    await achats.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
