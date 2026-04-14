const BASE_URL = 'https://fantasysports.yahooapis.com/fantasy/v2';

class YahooClient {
  constructor(auth, options = {}) {
    this.auth = auth;
    this.minInterval = options.minInterval || 2000;
    this.userAgent = options.userAgent || 'yahoo-fantasy-api/1.0';
    this._lastApiCall = 0;
    this._queue = Promise.resolve(); // serialize calls for rate limiting
    this._gameKeyCache = new Map(); // gameCode -> gameKey
    this._log = options.log || auth._log || ((type, msg) => console.log(`[YahooClient] ${msg}`));
  }

  /**
   * Rate-limited GET request to Yahoo Fantasy API.
   * Handles 401 (token expired) and 999 (rate limited) with retry.
   */
  async get(endpoint) {
    // Serialize all API calls through a queue to enforce rate limiting
    // even under concurrent usage.
    return this._queue = this._queue.then(
      () => this._doGet(endpoint),
      () => this._doGet(endpoint) // continue queue even if previous call failed
    );
  }

  async _doGet(endpoint) {
    await this.auth.getAccessToken();

    // Rate limit our own calls
    const now = Date.now();
    const timeSinceLast = now - this._lastApiCall;
    if (timeSinceLast < this.minInterval) {
      await new Promise(r => setTimeout(r, this.minInterval - timeSinceLast));
    }
    this._lastApiCall = Date.now();

    const url = `${BASE_URL}${endpoint}${endpoint.includes('?') ? '&' : '?'}format=json`;
    this._log('api', `GET ${endpoint}`);

    const makeRequest = async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30000);
      try {
        return await fetch(url, {
          headers: {
            Authorization: `Bearer ${this.auth.token.access_token}`,
            'User-Agent': this.userAgent,
          },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }
    };

    let res = await makeRequest();

    // Handle 401 - token expired
    if (res.status === 401) {
      this._log('warn', `401 on ${endpoint} — refreshing token`);
      await this.auth.refreshToken();
      res = await makeRequest();
      if (res.status === 401) {
        throw new Error('Yahoo API returned 401 after token refresh — re-authenticate');
      }
    }

    // Handle 999 - Yahoo rate limiting
    if (res.status === 999) {
      this._log('warn', `999 rate limited on ${endpoint} — waiting 5s`);
      await new Promise(r => setTimeout(r, 5000));
      res = await makeRequest();
      if (res.status === 999) {
        this._log('error', `999 persists on ${endpoint} after retry`);
        throw new Error('Yahoo rate limited (999). Try again in a moment.');
      }
    }

    if (!res.ok) {
      const text = await res.text();
      this._log('error', `${res.status} on ${endpoint}: ${text.substring(0, 300)}`);
      throw new Error(`Yahoo API error: ${res.status} on ${endpoint}`);
    }

    const data = await res.json();
    this._log('api', `OK ${endpoint}`);
    return data;
  }

  /**
   * Resolve a game code ('mlb', 'nhl', etc.) to its numeric game key.
   * Caches the result.
   */
  async resolveGameKey(gameCode) {
    if (!gameCode) throw new Error('gameCode is required');
    if (this._gameKeyCache.has(gameCode)) {
      return this._gameKeyCache.get(gameCode);
    }
    const data = await this.get(`/game/${gameCode}`);
    const gameKey = data.fantasy_content?.game?.[0]?.game_key;
    if (!gameKey) throw new Error(`Could not resolve game key for '${gameCode}'`);
    this._gameKeyCache.set(gameCode, gameKey);
    this._log('info', `Resolved ${gameCode} game key: ${gameKey}`);
    return gameKey;
  }

  /**
   * Build a league key from game key + league ID.
   */
  leagueKey(gameKey, leagueId) {
    return `${gameKey}.l.${leagueId}`;
  }

  /**
   * Discover all leagues the authenticated user belongs to for the given game codes.
   * Returns a flat array of league objects.
   */
  async getUserLeagues(gameCodes = ['mlb', 'nhl']) {
    // Resolve all game keys first
    const gameKeys = [];
    for (const code of gameCodes) {
      const key = await this.resolveGameKey(code);
      gameKeys.push({ code, key });
    }

    const keyList = gameKeys.map(g => g.key).join(',');
    const data = await this.get(`/users;use_login=1/games;game_keys=${keyList}/leagues`);

    const leagues = [];
    try {
      const games = data.fantasy_content.users[0].user[1].games;
      const gameCount = games.count;
      for (let i = 0; i < gameCount; i++) {
        const game = games[i].game;
        const gameInfo = game[0];
        const gameCode = gameInfo.code;
        const gameKey = gameInfo.game_key;
        const gameName = gameInfo.name;

        if (game[1] && game[1].leagues) {
          const leagueData = game[1].leagues;
          const leagueCount = leagueData.count;
          for (let j = 0; j < leagueCount; j++) {
            const lg = leagueData[j].league[0];
            leagues.push({
              name: lg.name,
              sport: gameCode,
              sportName: gameName,
              gameKey: gameKey,
              leagueId: lg.league_id,
              leagueKey: lg.league_key,
              season: lg.season,
              numTeams: lg.num_teams,
              draftStatus: lg.draft_status,
              scoringType: lg.scoring_type,
              url: lg.url,
            });
          }
        }
      }
    } catch (e) {
      this._log('error', `Error parsing leagues response: ${e.message}`);
      throw new Error(`Failed to parse leagues: ${e.message}`);
    }

    return leagues;
  }

  /**
   * Fetch league settings (roster positions, stat categories, etc.)
   *
   * NOTE: Uses the subresource syntax `/league/{key};out=settings` rather
   * than `/league/{key}/settings`. Yahoo's `/settings` sub-path returns a
   * STALE predraft snapshot (frozen at draft time) and never refreshes —
   * `is_auction_draft`, `uses_faab`, `draft_status`, etc. all come back wrong.
   * The `;out=settings` subresource syntax returns fresh post-draft values.
   */
  async getLeagueSettings(leagueKey) {
    if (!leagueKey) throw new Error('leagueKey is required');
    const data = await this.get(`/league/${leagueKey};out=settings`);
    try {
      const league = data.fantasy_content.league;
      const meta = league[0];
      const settings = league[1].settings[0];
      return { meta, settings };
    } catch (e) {
      throw new Error(`Failed to parse league settings: ${e.message}`);
    }
  }

  /**
   * Fetch draft results for a league. For auction drafts, each pick includes
   * the auction `cost` (dollars paid). Returns an array of:
   *   { pick, round, cost, teamKey, playerKey }
   *
   * Draft results don't change after the draft completes, so this is safe
   * to cache for the entire season.
   */
  async getDraftResults(leagueKey) {
    if (!leagueKey) throw new Error('leagueKey is required');
    const data = await this.get(`/league/${leagueKey}/draftresults`);
    try {
      const dr = data.fantasy_content.league[1].draft_results;
      const count = dr.count;
      const picks = [];
      for (let i = 0; i < count; i++) {
        const result = dr[i].draft_result;
        picks.push({
          pick: result.pick,
          round: result.round,
          cost: result.cost != null ? Number(result.cost) : null,
          teamKey: result.team_key,
          playerKey: result.player_key,
        });
      }
      return picks;
    } catch (e) {
      throw new Error(`Failed to parse draft results: ${e.message}`);
    }
  }

  /**
   * Fetch all teams in a league.
   */
  async getLeagueTeams(leagueKey) {
    if (!leagueKey) throw new Error('leagueKey is required');
    const data = await this.get(`/league/${leagueKey}/teams`);
    try {
      const teams = [];
      const teamsData = data.fantasy_content.league[1].teams;
      const count = teamsData.count;
      for (let i = 0; i < count; i++) {
        const team = teamsData[i].team[0];
        const info = {};
        for (const item of team) {
          if (typeof item === 'object' && !Array.isArray(item)) {
            Object.assign(info, item);
          }
        }
        teams.push({
          teamKey: info.team_key,
          teamId: info.team_id,
          name: info.name,
          managerName: info.managers?.[0]?.manager?.nickname,
        });
      }
      return teams;
    } catch (e) {
      throw new Error(`Failed to parse league teams: ${e.message}`);
    }
  }
}

module.exports = { YahooClient };
