import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import testPool from "../../src/config/test-database.js";
import { createLeaderboardRouter } from "../../src/modules/leaderboard/leaderboard.routes.js";
import { reportMatch } from "../../src/modules/matches/match.service.js";
import { voidMatch } from "../../src/modules/matches/match-void.service.js";
import {
  InvalidPlayerTokenError,
} from "../../src/modules/player-auth/player-auth.js";

const playerId = "33333333-3333-4333-8333-333333333333";
const testPlayerVerifier = {
  async verify(token: string) {
    if (token !== "test-player-token") {
      throw new InvalidPlayerTokenError();
    }
    return { playerId };
  },
};
const app = express();

app.use(express.json());
app.use(
  "/api/v1/leagues",
  createLeaderboardRouter(testPool, testPlayerVerifier)
);

let periodId: string;
let leagueId: string;

async function createMembers(
  members: Array<{
    playerId: string;
    score: number;
    scoreReachedAt: string | null;
  }>
) {
  for (const member of members) {
    await testPool.query(
      `
      INSERT INTO league_members (
        league_id, period_id, player_id, score, score_reached_at
      )
      VALUES ($1, $2, $3, $4, $5)
      `,
      [
        leagueId,
        periodId,
        member.playerId,
        member.score,
        member.scoreReachedAt,
      ]
    );
  }
}

describe("Leaderboard API", () => {
  beforeAll(async () => {
    const result = await testPool.query(
      "SELECT current_database() AS name"
    );

    if (result.rows[0].name !== "hexabout_leagues_test") {
      throw new Error("Tests must run only against hexabout_leagues_test");
    }
  });

  beforeEach(async () => {
    const result = await testPool.query(
      "SELECT current_database() AS name"
    );

    if (result.rows[0].name !== "hexabout_leagues_test") {
      throw new Error("Refusing to write to a non-test database");
    }

    periodId = randomUUID();
    leagueId = randomUUID();

    await testPool.query(
      `
      INSERT INTO league_periods (id, starts_at, ends_at, status)
      VALUES ($1, NOW() - INTERVAL '1 day', NOW() + INTERVAL '7 days', 'active')
      `,
      [periodId]
    );

    await testPool.query(
      `
      INSERT INTO leagues (id, period_id, name)
      VALUES ($1, $2, 'Leaderboard Test League')
      `,
      [leagueId, periodId]
    );
  });

  afterEach(async () => {
    if (!periodId || !leagueId) {
      return;
    }

    await testPool.query(
      `
      DELETE FROM admin_audit_logs
      WHERE target_id IN (
        SELECT id FROM match_results WHERE league_id = $1
      )
      `,
      [leagueId]
    );
    await testPool.query(
      `
      DELETE FROM score_events
      WHERE match_result_id IN (
        SELECT id FROM match_results WHERE league_id = $1
      )
      `,
      [leagueId]
    );
    await testPool.query("DELETE FROM match_results WHERE league_id = $1", [
      leagueId,
    ]);
    await testPool.query(
      "DELETE FROM league_members WHERE league_id = $1",
      [leagueId]
    );
    await testPool.query(
      "DELETE FROM admin_users WHERE email = $1",
      ["leaderboard-void-test@example.invalid"]
    );
    await testPool.query("DELETE FROM leagues WHERE id = $1", [leagueId]);
    await testPool.query("DELETE FROM league_periods WHERE id = $1", [
      periodId,
    ]);
  });

  afterAll(async () => {
    await testPool.end();
  });

  it("sorts by score, score time, and player ID with sequential ranks", async () => {
    await createMembers([
      {
        playerId: "44444444-4444-4444-8444-444444444444",
        score: 30,
        scoreReachedAt: "2026-01-03T00:00:00Z",
      },
      {
        playerId: "33333333-3333-4333-8333-333333333333",
        score: 20,
        scoreReachedAt: "2026-01-02T00:00:00Z",
      },
      {
        playerId: "22222222-2222-4222-8222-222222222222",
        score: 20,
        scoreReachedAt: "2026-01-01T00:00:00Z",
      },
      {
        playerId: "11111111-1111-4111-8111-111111111111",
        score: 20,
        scoreReachedAt: "2026-01-01T00:00:00Z",
      },
    ]);

    const response = await request(app).get(
      `/api/v1/leagues/${leagueId}/leaderboard`
    ).set("Authorization", "Bearer test-player-token");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      data: [
        {
          rank: 1,
          playerId: "44444444-4444-4444-8444-444444444444",
          score: 30,
        },
        {
          rank: 2,
          playerId: "11111111-1111-4111-8111-111111111111",
          score: 20,
        },
        {
          rank: 3,
          playerId: "22222222-2222-4222-8222-222222222222",
          score: 20,
        },
        {
          rank: 4,
          playerId: "33333333-3333-4333-8333-333333333333",
          score: 20,
        },
      ],
      error: null,
    });
  });

  it("preserves NULLS LAST and player ID ordering for equal scores", async () => {
    await createMembers([
      {
        playerId: "33333333-3333-4333-8333-333333333333",
        score: 0,
        scoreReachedAt: null,
      },
      {
        playerId: "11111111-1111-4111-8111-111111111111",
        score: 0,
        scoreReachedAt: null,
      },
      {
        playerId: "22222222-2222-4222-8222-222222222222",
        score: 0,
        scoreReachedAt: "2026-01-01T00:00:00Z",
      },
    ]);

    const response = await request(app)
      .get(`/api/v1/leagues/${leagueId}/leaderboard`)
.set("Authorization", "Bearer test-player-token");

    expect(response.status).toBe(200);
    expect(response.body.data.map((entry: { playerId: string }) => entry.playerId))
      .toEqual([
        "22222222-2222-4222-8222-222222222222",
        "11111111-1111-4111-8111-111111111111",
        "33333333-3333-4333-8333-333333333333",
      ]);
  });

  it("reorders tied players using the restored award timestamp after a void", async () => {
    const winnerId = randomUUID();
    const loserId = randomUUID();
    const comparisonPlayerId = randomUUID();
    const adminId = randomUUID();

    await createMembers([
      { playerId: winnerId, score: 0, scoreReachedAt: null },
      { playerId: loserId, score: 0, scoreReachedAt: null },
      { playerId: comparisonPlayerId, score: 0, scoreReachedAt: null },
    ]);
    await testPool.query(
      `
      INSERT INTO admin_users (id, email, password_hash, role)
      VALUES ($1, 'leaderboard-void-test@example.invalid', 'test-hash', 'admin')
      `,
      [adminId]
    );

    const firstReport = await reportMatch(
      {
        externalMatchId: "leaderboard-void-older",
        leagueId,
        winnerId,
        loserId,
      },
      testPool
    );
    const firstMatch = await testPool.query(
      "SELECT id FROM match_results WHERE external_match_id = $1",
      ["leaderboard-void-older"]
    );
    const comparisonFirst = await reportMatch(
      {
        externalMatchId: "leaderboard-void-comparison-first",
        leagueId,
        winnerId: comparisonPlayerId,
        loserId,
      },
      testPool
    );
    const comparisonFirstMatch = await testPool.query(
      "SELECT id FROM match_results WHERE external_match_id = $1",
      ["leaderboard-void-comparison-first"]
    );
    const comparisonSecond = await reportMatch(
      {
        externalMatchId: "leaderboard-void-comparison-second",
        leagueId,
        winnerId: comparisonPlayerId,
        loserId,
      },
      testPool
    );
    const comparisonSecondMatch = await testPool.query(
      "SELECT id FROM match_results WHERE external_match_id = $1",
      ["leaderboard-void-comparison-second"]
    );
    const secondReport = await reportMatch(
      {
        externalMatchId: "leaderboard-void-newer",
        leagueId,
        winnerId,
        loserId,
      },
      testPool
    );
    const secondMatch = await testPool.query(
      "SELECT id FROM match_results WHERE external_match_id = $1",
      ["leaderboard-void-newer"]
    );

    expect(firstReport.duplicate).toBe(false);
    expect(comparisonFirst.duplicate).toBe(false);
    expect(comparisonSecond.duplicate).toBe(false);
    expect(secondReport.duplicate).toBe(false);

    // Keep the award times tied to real persisted events, but space them
    // deterministically relative to the first award so the comparison time
    // is strictly between the winner's two award times.
    await testPool.query(
      `
      UPDATE score_events AS event
      SET created_at = first_award.created_at + CASE event.match_result_id
        WHEN $2 THEN INTERVAL '1 second'
        WHEN $3 THEN INTERVAL '2 seconds'
        WHEN $4 THEN INTERVAL '3 seconds'
        ELSE INTERVAL '0 seconds'
      END
      FROM score_events AS first_award
      WHERE first_award.match_result_id = $1
        AND first_award.event_type = 'award'
        AND event.match_result_id = ANY($5::uuid[])
        AND event.event_type = 'award'
      `,
      [
        firstMatch.rows[0].id,
        comparisonFirstMatch.rows[0].id,
        comparisonSecondMatch.rows[0].id,
        secondMatch.rows[0].id,
        [
          firstMatch.rows[0].id,
          comparisonFirstMatch.rows[0].id,
          comparisonSecondMatch.rows[0].id,
          secondMatch.rows[0].id,
        ],
      ]
    );

    await testPool.query(
      `
      UPDATE league_members AS member
      SET score_reached_at = (
        SELECT MAX(event.created_at)
        FROM score_events event
        JOIN match_results result_row ON result_row.id = event.match_result_id
        WHERE event.player_id = member.player_id
          AND result_row.league_id = member.league_id
          AND event.event_type = 'award'
          AND result_row.status = 'reported'
      )
      WHERE member.league_id = $1
        AND member.player_id = ANY($2::uuid[])
      `,
      [leagueId, [winnerId, comparisonPlayerId]]
    );

    const awardTimes = await testPool.query(
      `
      SELECT result_row.external_match_id, event.created_at
      FROM score_events event
      JOIN match_results result_row ON result_row.id = event.match_result_id
      WHERE result_row.id = ANY($1::uuid[])
        AND event.event_type = 'award'
      `,
      [[
        firstMatch.rows[0].id,
        comparisonSecondMatch.rows[0].id,
        secondMatch.rows[0].id,
      ]]
    );
    const firstAwardTime = awardTimes.rows.find(
      (row: { external_match_id: string }) =>
        row.external_match_id === "leaderboard-void-older"
    )?.created_at as Date;
    const comparisonAwardTime = awardTimes.rows.find(
      (row: { external_match_id: string }) =>
        row.external_match_id === "leaderboard-void-comparison-second"
    )?.created_at as Date;
    const secondAwardTime = awardTimes.rows.find(
      (row: { external_match_id: string }) =>
        row.external_match_id === "leaderboard-void-newer"
    )?.created_at as Date;

    expect(firstAwardTime.getTime()).toBeLessThan(comparisonAwardTime.getTime());
    expect(comparisonAwardTime.getTime()).toBeLessThan(secondAwardTime.getTime());

    const beforeVoid = await request(app)
      .get(`/api/v1/leagues/${leagueId}/leaderboard`)
.set("Authorization", "Bearer test-player-token");
    expect(beforeVoid.status).toBe(200);
    expect(beforeVoid.body.data.slice(0, 2).map(
      (entry: { playerId: string }) => entry.playerId
    )).toEqual([comparisonPlayerId, winnerId]);
    expect(beforeVoid.body.data[0].score).toBe(2);
    expect(beforeVoid.body.data[1].score).toBe(2);

    await voidMatch(
      {
        matchId: secondMatch.rows[0].id as string,
        adminId,
        reason: "Leaderboard timestamp regression test",
      },
      testPool
    );
    await voidMatch(
      {
        matchId: comparisonFirstMatch.rows[0].id as string,
        adminId,
        reason: "Keep tied scores after leaderboard timestamp regression test",
      },
      testPool
    );

    const afterVoid = await request(app)
      .get(`/api/v1/leagues/${leagueId}/leaderboard`)
.set("Authorization", "Bearer test-player-token");
    expect(afterVoid.status).toBe(200);
    expect(afterVoid.body.data.slice(0, 2).map(
      (entry: { playerId: string }) => entry.playerId
    )).toEqual([winnerId, comparisonPlayerId]);
    expect(afterVoid.body.data[0].score).toBe(1);
    expect(afterVoid.body.data[1].score).toBe(1);

    const restoredTimestamp = await testPool.query(
      `
      SELECT member.score_reached_at = award.created_at AS timestamp_restored
      FROM league_members member
      JOIN score_events award
        ON award.player_id = member.player_id
       AND award.event_type = 'award'
      WHERE member.league_id = $1
        AND member.player_id = $2
        AND award.match_result_id = $3
      `,
      [leagueId, winnerId, firstMatch.rows[0].id]
    );
    expect(restoredTimestamp.rows[0].timestamp_restored).toBe(true);
  });

  it("returns no more than 50 players", async () => {
    const members = Array.from({ length: 50 }, (_, index) => ({
      playerId: `00000000-0000-4000-8000-${(index + 1)
        .toString(16)
        .padStart(12, "0")}`,
      score: index + 1,
      scoreReachedAt: "2026-01-01T00:00:00Z",
    }));

    await createMembers(members);

    const response = await request(app).get(
      `/api/v1/leagues/${leagueId}/leaderboard`
    ).set("Authorization", "Bearer test-player-token");

    expect(response.status).toBe(200);
    expect(response.body.data).toHaveLength(50);
    expect(response.body.data[0]).toEqual({
      rank: 1,
      playerId: "00000000-0000-4000-8000-000000000032",
      score: 50,
    });
    expect(response.body.data[49]).toEqual({
      rank: 50,
      playerId: "00000000-0000-4000-8000-000000000001",
      score: 1,
    });

    await expect(
      testPool.query(
        `
        INSERT INTO league_members (
          league_id, period_id, player_id, score, score_reached_at
        )
        VALUES ($1, $2, $3, 0, NOW())
        `,
        [
          leagueId,
          periodId,
          "ffffffff-ffff-4fff-8fff-ffffffffffff",
        ]
      )
    ).rejects.toMatchObject({
      constraint: "league_member_limit",
    });
  });

  it("enforces the 50-player cap during concurrent membership writes", async () => {
    const members = Array.from({ length: 49 }, (_, index) => ({
      playerId: `10000000-0000-4000-8000-${(index + 1)
        .toString(16)
        .padStart(12, "0")}`,
      score: 0,
      scoreReachedAt: null,
    }));

    await createMembers(members);

    const insert = (playerId: string) =>
      testPool.query(
        `
        INSERT INTO league_members (league_id, period_id, player_id)
        VALUES ($1, $2, $3)
        `,
        [leagueId, periodId, playerId]
      );

    const results = await Promise.allSettled([
      insert("20000000-0000-4000-8000-000000000001"),
      insert("20000000-0000-4000-8000-000000000002"),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);

    const count = await testPool.query(
      "SELECT COUNT(*)::int AS count FROM league_members WHERE league_id = $1",
      [leagueId]
    );
    expect(count.rows[0].count).toBe(50);
  });

  it("returns 404 when the league does not exist", async () => {
    const response = await request(app).get(
      `/api/v1/leagues/${randomUUID()}/leaderboard`
    ).set("Authorization", "Bearer test-player-token");

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      success: false,
      data: null,
      error: {
        message: "League not found",
      },
    });
  });

  it("returns an empty array when the league has no members", async () => {
    const response = await request(app).get(
      `/api/v1/leagues/${leagueId}/leaderboard`
    ).set("Authorization", "Bearer test-player-token");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      data: [],
      error: null,
    });
  });

  it("returns 400 when the league ID is not a UUID", async () => {
    const response = await request(app).get(
      "/api/v1/leagues/not-a-uuid/leaderboard"
    ).set("Authorization", "Bearer test-player-token");

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.data).toBeNull();
    expect(response.body.error.message).toBe("Invalid request parameters");
  });
});
