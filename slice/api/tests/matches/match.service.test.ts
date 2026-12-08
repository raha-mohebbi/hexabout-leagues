
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import testPool from "../../src/config/test-database.js";
import { reportMatch } from "../../src/modules/matches/match.service.js";

const periodId = "11111111-1111-4111-8111-111111111111";
const leagueId = "22222222-2222-4222-8222-222222222222";
const winnerId = "33333333-3333-4333-8333-333333333333";
const loserId = "44444444-4444-4444-8444-444444444444";
const outsiderId = "55555555-5555-4555-8555-555555555555";

describe("Match service", () => {
  beforeAll(async () => {
    const result = await testPool.query(
      "SELECT current_database() AS name"
    );

    if (result.rows[0].name !== "hexabout_leagues_test") {
      throw new Error(
        "Tests must run only against hexabout_leagues_test"
      );
    }
  });

  beforeEach(async () => {
    // Safety check before cleaning test data.
    const result = await testPool.query(
      "SELECT current_database() AS name"
    );

    if (result.rows[0].name !== "hexabout_leagues_test") {
      throw new Error("Refusing to clean a non-test database");
    }

    // Clean test data before each test.
    await testPool.query(`
      TRUNCATE TABLE
        admin_audit_logs,
        admin_users,
        score_events,
        match_results,
        league_members,
        leagues,
        league_periods
      CASCADE
    `);

    // Create an active league period.
    await testPool.query(
      `
      INSERT INTO league_periods (
        id,
        starts_at,
        ends_at,
        status
      )
      VALUES (
        $1,
        NOW() - INTERVAL '1 day',
        NOW() + INTERVAL '7 days',
        'active'
      )
      `,
      [periodId]
    );

    // Create a test league.
    await testPool.query(
      `
      INSERT INTO leagues (id, period_id, name)
      VALUES ($1, $2, 'Test League')
      `,
      [leagueId, periodId]
    );

    // Add winner and loser to the league.
    await testPool.query(
      `
      INSERT INTO league_members (
        league_id,
        period_id,
        player_id
      )
      VALUES
        ($1, $2, $3),
        ($1, $2, $4)
      `,
      [leagueId, periodId, winnerId, loserId]
    );
  });

  afterAll(async () => {
    await testPool.end();
  });

  it("should report a match and increase the winner's score", async () => {
    const result = await reportMatch(
      {
        externalMatchId: "test-match-001",
        leagueId,
        winnerId,
        loserId,
      },
      testPool
    );

    expect(result.duplicate).toBe(false);
    expect(result.status).toBe("reported");

    const scoreResult = await testPool.query(
      `
      SELECT score
      FROM league_members
      WHERE league_id = $1
        AND player_id = $2
      `,
      [leagueId, winnerId]
    );

    expect(scoreResult.rows[0].score).toBe(1);

    const eventResult = await testPool.query(
      `
      SELECT COUNT(*)::int AS count
      FROM score_events
      WHERE player_id = $1
        AND event_type = 'award'
      `,
      [winnerId]
    );

    expect(eventResult.rows[0].count).toBe(1);

    const timestampResult = await testPool.query(
      `
      SELECT lm.score_reached_at = event.created_at AS timestamp_matches
      FROM league_members lm
      JOIN score_events event
        ON event.player_id = lm.player_id
       AND event.event_type = 'award'
      JOIN match_results result_row
        ON result_row.id = event.match_result_id
       AND result_row.league_id = lm.league_id
      WHERE lm.league_id = $1
        AND lm.player_id = $2
        AND result_row.external_match_id = $3
      `,
      [leagueId, winnerId, "test-match-001"]
    );

    expect(timestampResult.rows[0].timestamp_matches).toBe(true);
  });

  it("should not award points twice for a duplicate match", async () => {
    const input = {
      externalMatchId: "test-match-duplicate",
      leagueId,
      winnerId,
      loserId,
    };

    const firstResult = await reportMatch(input, testPool);
    const secondResult = await reportMatch(input, testPool);

    expect(secondResult.matchId).toBe(firstResult.matchId);
    expect(firstResult.duplicate).toBe(false);
    expect(secondResult.duplicate).toBe(true);

    const scoreResult = await testPool.query(
      `
      SELECT score
      FROM league_members
      WHERE league_id = $1
        AND player_id = $2
      `,
      [leagueId, winnerId]
    );

    expect(scoreResult.rows[0].score).toBe(1);

    const eventResult = await testPool.query(
      `
      SELECT COUNT(*)::int AS count
      FROM score_events
      WHERE player_id = $1
        AND event_type = 'award'
      `,
      [winnerId]
    );

    expect(eventResult.rows[0].count).toBe(1);
  });

  it("should process concurrent duplicate reports only once", async () => {
    const input = {
      externalMatchId: "test-match-concurrent-duplicate",
      leagueId,
      winnerId,
      loserId,
    };

    const results = await Promise.all([
      reportMatch(input, testPool),
      reportMatch(input, testPool),
    ]);

    expect(results.map((result) => result.duplicate).sort()).toEqual([
      false,
      true,
    ]);

    const scoreResult = await testPool.query(
      `
      SELECT score
      FROM league_members
      WHERE league_id = $1
        AND player_id = $2
      `,
      [leagueId, winnerId]
    );

    const matchResult = await testPool.query(
      `
      SELECT COUNT(*)::int AS count
      FROM match_results
      WHERE external_match_id = $1
      `,
      [input.externalMatchId]
    );

    const eventResult = await testPool.query(
      `
      SELECT COUNT(*)::int AS count
      FROM score_events
      WHERE player_id = $1
        AND event_type = 'award'
      `,
      [winnerId]
    );

    expect(scoreResult.rows[0].score).toBe(1);
    expect(matchResult.rows[0].count).toBe(1);
    expect(eventResult.rows[0].count).toBe(1);
  });

  it("should serialize distinct concurrent reports for the same winner", async () => {
    const inputs = [
      {
        externalMatchId: "test-match-concurrent-distinct-1",
        leagueId,
        winnerId,
        loserId,
      },
      {
        externalMatchId: "test-match-concurrent-distinct-2",
        leagueId,
        winnerId,
        loserId,
      },
    ];

    await Promise.all(inputs.map((input) => reportMatch(input, testPool)));

    const stateResult = await testPool.query(
      `
      SELECT
        member.score,
        member.score = (
          SELECT SUM(event.points)::int
          FROM score_events event
          JOIN match_results result_row ON result_row.id = event.match_result_id
          WHERE event.player_id = member.player_id
            AND result_row.league_id = member.league_id
            AND event.event_type = 'award'
            AND result_row.status = 'reported'
            AND NOT EXISTS (
              SELECT 1
              FROM score_events reversal
              WHERE reversal.match_result_id = event.match_result_id
                AND reversal.player_id = event.player_id
                AND reversal.event_type = 'reversal'
            )
        ) AS score_matches_awards,
        member.score_reached_at IS NOT DISTINCT FROM (
          SELECT MAX(event.created_at)
          FROM score_events event
          JOIN match_results result_row ON result_row.id = event.match_result_id
          WHERE event.player_id = member.player_id
            AND result_row.league_id = member.league_id
            AND event.event_type = 'award'
            AND result_row.status = 'reported'
            AND NOT EXISTS (
              SELECT 1
              FROM score_events reversal
              WHERE reversal.match_result_id = event.match_result_id
                AND reversal.player_id = event.player_id
                AND reversal.event_type = 'reversal'
            )
        ) AS timestamp_matches_awards
      FROM league_members member
      WHERE member.league_id = $1
        AND member.player_id = $2
      `,
      [leagueId, winnerId]
    );

    expect(stateResult.rows[0]).toMatchObject({
      score: 2,
      score_matches_awards: true,
      timestamp_matches_awards: true,
    });
  });

  it("should lock two-player reports in the same order regardless of winner", async () => {
    const results = await Promise.all([
      reportMatch(
        {
          externalMatchId: "test-match-concurrent-order-forward",
          leagueId,
          winnerId,
          loserId,
        },
        testPool
      ),
      reportMatch(
        {
          externalMatchId: "test-match-concurrent-order-reverse",
          leagueId,
          winnerId: loserId,
          loserId: winnerId,
        },
        testPool
      ),
    ]);

    expect(results.map((result) => result.duplicate)).toEqual([
      false,
      false,
    ]);

    const scores = await testPool.query(
      `
      SELECT player_id, score
      FROM league_members
      WHERE league_id = $1
      ORDER BY player_id
      `,
      [leagueId]
    );
    expect(scores.rows).toEqual([
      { player_id: winnerId, score: 1 },
      { player_id: loserId, score: 1 },
    ].sort((left, right) => left.player_id.localeCompare(right.player_id)));
  });

  it("should reject a match if a player is not a league member", async () => {
    await expect(
      reportMatch(
        {
          externalMatchId: "test-match-outsider",
          leagueId,
          winnerId: outsiderId,
          loserId,
        },
        testPool
      )
    ).rejects.toMatchObject({
      statusCode: 422,
    });

    const matchResult = await testPool.query(
      `
      SELECT COUNT(*)::int AS count
      FROM match_results
      WHERE external_match_id = $1
      `,
      ["test-match-outsider"]
    );

    expect(matchResult.rows[0].count).toBe(0);

    const eventResult = await testPool.query(
      `
      SELECT COUNT(*)::int AS count
      FROM score_events
      `
    );

    expect(eventResult.rows[0].count).toBe(0);
  });

  it("should reject the same match ID with different data", async () => {
    const input = {
      externalMatchId: "test-match-conflict",
      leagueId,
      winnerId,
      loserId,
    };

    const firstResult = await reportMatch(input, testPool);

    expect(firstResult.duplicate).toBe(false);

    await expect(
      reportMatch(
        {
          ...input,
          winnerId: loserId,
          loserId: winnerId,
        },
        testPool
      )
    ).rejects.toMatchObject({
      statusCode: 409,
    });

    const matchResult = await testPool.query(
      `
      SELECT COUNT(*)::int AS count
      FROM match_results
      WHERE external_match_id = $1
      `,
      [input.externalMatchId]
    );

    expect(matchResult.rows[0].count).toBe(1);

    const scoreResult = await testPool.query(
      `
      SELECT score
      FROM league_members
      WHERE league_id = $1
        AND player_id = $2
      `,
      [leagueId, winnerId]
    );

    expect(scoreResult.rows[0].score).toBe(1);
  });

  it("should recognize a duplicate report after the league period ends", async () => {
    const input = {
      externalMatchId: "test-match-after-period",
      leagueId,
      winnerId,
      loserId,
    };

    const firstResult = await reportMatch(input, testPool);

    expect(firstResult.duplicate).toBe(false);

    await testPool.query(
      `
      UPDATE league_periods
      SET
        status = 'completed',
        ends_at = NOW() - INTERVAL '1 hour'
      WHERE id = $1
      `,
      [periodId]
    );

    const secondResult = await reportMatch(input, testPool);

    expect(secondResult.matchId).toBe(firstResult.matchId);
    expect(secondResult.duplicate).toBe(true);

    const scoreResult = await testPool.query(
      `
      SELECT score
      FROM league_members
      WHERE league_id = $1
        AND player_id = $2
      `,
      [leagueId, winnerId]
    );

    expect(scoreResult.rows[0].score).toBe(1);
  });

  it("should reject a new match in an inactive league", async () => {
    await testPool.query(
      `
      UPDATE league_periods
      SET status = 'completed'
      WHERE id = $1
      `,
      [periodId]
    );

    await expect(
      reportMatch(
        {
          externalMatchId: "test-match-inactive-league",
          leagueId,
          winnerId,
          loserId,
        },
        testPool
      )
    ).rejects.toMatchObject({
      statusCode: 404,
    });

    const matchResult = await testPool.query(
      `
      SELECT COUNT(*)::int AS count
      FROM match_results
      WHERE external_match_id = $1
      `,
      ["test-match-inactive-league"]
    );

    expect(matchResult.rows[0].count).toBe(0);
  });
});
