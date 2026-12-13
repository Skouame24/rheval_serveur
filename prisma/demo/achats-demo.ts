// ============================================================
// prisma/demo/achats-demo.ts
// Demandes d'achat — DÉMONSTRATION UNIQUEMENT : attribue aux comptes fictifs
// leurs rôles Achats (Service Achats, Finance) lus dans comptes-demo.json
// (champ rolesAchats), pour jouer tout le parcours en changeant de profil.
//
// N'efface rien : ajoute seulement les rôles manquants (sans doublon).
// Refuse de s'exécuter sur une base de production.
//
//   npm run demo:achats -- --confirmer
// ============================================================

import 'dotenv/config';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient as PrismaAchatsClient } from '@prisma-achats/client';

/** Hôtes Neon de production : Évaluations / Demandes / Caisse, et le projet Achats */
const BASES_PRODUCTION = ['ep-withered-mountain', 'ep-sweet-smoke', 'ep-falling-fog'];

interface CompteDemo {
  cle: string;
  id: string;
  prenom: string;
  nom: string;
  rolesAchats?: string[];
}

function arreter(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

async function main() {
  if (!process.argv.includes('--confirmer')) arreter('Ajoutez --confirmer pour attribuer les rôles Achats de démonstration.');
  const url = process.env.DATABASE_ACHATS_URL;
  if (!url) arreter('DATABASE_ACHATS_URL absente.');
  if (!/[?&]schema=achats(&|$)/.test(url)) arreter('DATABASE_ACHATS_URL doit viser le schéma achats.');
  const hote = new URL(url).hostname;
  if (BASES_PRODUCTION.some((p) => hote.startsWith(p))) arreter(`${hote} est une base de PRODUCTION. Ce script ne sert qu'à la démo.`);

  const comptes = (JSON.parse(readFileSync(join(__dirname, 'comptes-demo.json'), 'utf-8')) as { comptes: CompteDemo[] }).comptes;
  const prisma = new PrismaAchatsClient();
  try {
    console.log(`Base Achats de démo : ${hote}`);
    for (const c of comptes) {
      for (const role of c.rolesAchats ?? []) {
        await prisma.habilitations.upsert({
          where: { userId_role: { userId: c.id, role } },
          update: { actif: true, userNom: `${c.prenom} ${c.nom}` },
          create: { userId: c.id, userNom: `${c.prenom} ${c.nom}`, role },
        });
        console.log(`✓ ${role.padEnd(8)} ${c.prenom} ${c.nom}`);
      }
    }
    console.log('\nRôles automatiques : RH et DRH → Ressources humaines ; Directeur Général → Direction ; Administrateur → Administration.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
