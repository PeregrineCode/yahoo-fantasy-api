#!/usr/bin/env node
const path = require('path');

// Load .env from current working directory (if dotenv is available)
try { require('dotenv').config(); } catch (e) { /* dotenv is optional */ }

const { createClient } = require('./index');

const tokenFile = path.join(process.cwd(), '.yahoo-token.json');
const certsDir = path.join(process.cwd(), 'certs');

const { auth, client } = createClient({ tokenFile, certsDir });

const command = process.argv[2];

async function main() {
  switch (command) {
    case 'authenticate':
      return authenticate();
    case 'token-status':
      return tokenStatus();
    case 'list-leagues':
      return listLeagues();
    case 'league-settings':
      return leagueSettings();
    default:
      usage();
  }
}

function usage() {
  console.log(`
Usage: yahoo-fantasy-api <command>

Commands:
  authenticate      Interactive OAuth flow (opens browser)
  token-status      Show current token info
  list-leagues      Discover all your fantasy leagues
  league-settings   Pull settings for all leagues (or specify league key)

Examples:
  npx yahoo-fantasy-api authenticate
  npx yahoo-fantasy-api list-leagues
  npx yahoo-fantasy-api league-settings 469.l.75479
`);
}

async function authenticate() {
  console.log('Starting interactive Yahoo OAuth...');
  try {
    const token = await auth.authenticateInteractive(3000);
    console.log('\nAuthentication successful!');
    console.log(`Token expires: ${new Date(token.expires_at).toISOString()}`);
  } catch (e) {
    console.error(`Authentication failed: ${e.message}`);
    process.exit(1);
  }
}

function tokenStatus() {
  if (!auth.isAuthenticated()) {
    console.log('Not authenticated. Run: npx yahoo-fantasy-api authenticate');
    return;
  }
  const t = auth.token;
  const expiresAt = new Date(t.expires_at);
  const expiresIn = Math.round((t.expires_at - Date.now()) / 1000);
  const expired = expiresIn <= 0;

  console.log(`Token file:  ${tokenFile}`);
  console.log(`Expires at:  ${expiresAt.toISOString()}`);
  console.log(`Expires in:  ${expired ? 'EXPIRED' : `${expiresIn}s (${Math.round(expiresIn / 60)}min)`}`);
  console.log(`Has refresh: ${t.refresh_token ? 'yes' : 'no'}`);
}

async function listLeagues() {
  if (!auth.isAuthenticated()) {
    console.error('Not authenticated. Run: npx yahoo-fantasy-api authenticate');
    process.exit(1);
  }

  console.log('Discovering leagues...\n');
  const leagues = await client.getUserLeagues(['mlb', 'nhl', 'nfl', 'nba']);

  if (leagues.length === 0) {
    console.log('No leagues found.');
    return;
  }

  // Group by sport
  const bySport = {};
  for (const lg of leagues) {
    if (!bySport[lg.sportName]) bySport[lg.sportName] = [];
    bySport[lg.sportName].push(lg);
  }

  for (const [sport, sLeagues] of Object.entries(bySport)) {
    console.log(`=== ${sport} ===`);
    for (const lg of sLeagues) {
      console.log(`  ${lg.name}`);
      console.log(`    League Key: ${lg.leagueKey}`);
      console.log(`    League ID:  ${lg.leagueId}`);
      console.log(`    Season:     ${lg.season}`);
      console.log(`    Teams:      ${lg.numTeams}`);
      console.log(`    Scoring:    ${lg.scoringType}`);
      console.log(`    Draft:      ${lg.draftStatus}`);
      console.log();
    }
  }
}

async function leagueSettings() {
  if (!auth.isAuthenticated()) {
    console.error('Not authenticated. Run: npx yahoo-fantasy-api authenticate');
    process.exit(1);
  }

  const specificKey = process.argv[3];

  if (specificKey) {
    // Fetch settings for a specific league
    console.log(`Fetching settings for ${specificKey}...\n`);
    const settings = await client.getLeagueSettings(specificKey);
    console.log(JSON.stringify(settings, null, 2));
    return;
  }

  // Fetch settings for all leagues
  console.log('Discovering leagues...\n');
  const leagues = await client.getUserLeagues(['mlb', 'nhl', 'nfl', 'nba']);

  for (const lg of leagues) {
    console.log(`\n${'='.repeat(60)}`);
    console.log(`${lg.sportName} — ${lg.name} (${lg.leagueKey})`);
    console.log('='.repeat(60));
    try {
      const settings = await client.getLeagueSettings(lg.leagueKey);
      console.log(JSON.stringify(settings, null, 2));
    } catch (e) {
      console.error(`  Error: ${e.message}`);
    }
  }
}

main().catch(e => {
  console.error(e.message);
  process.exit(1);
});
