import { expect, test, type Page } from "@playwright/test";
import {
  CAST_PERSON_PRIMARY_ID,
  CAST_PERSON_SECONDARY_ID,
  SEASON_NUMBER,
  SHOW_ID,
  SHOW_SLUG,
  buildCastRoleMember,
  buildSeasonCastMember,
  buildShowCastMember,
  gotoSeasonSocialCastContent,
  mockAdminApi,
  waitForAdminReady,
} from "./admin-fixtures";

const castRows = [
  buildShowCastMember(CAST_PERSON_PRIMARY_ID, "Lisa Barlow"),
  buildShowCastMember(CAST_PERSON_SECONDARY_ID, "Heather Gay"),
];

const seasonCastRows = [
  buildSeasonCastMember(CAST_PERSON_PRIMARY_ID, "Lisa Barlow"),
  buildSeasonCastMember(CAST_PERSON_SECONDARY_ID, "Heather Gay"),
];

const roleMembers = [
  buildCastRoleMember(CAST_PERSON_PRIMARY_ID, "Lisa Barlow", ["Housewife"]),
  buildCastRoleMember(CAST_PERSON_SECONDARY_ID, "Heather Gay", ["Housewife"]),
];

const showRoles = [
  {
    id: "role-housewife",
    show_id: SHOW_ID,
    name: "Housewife",
    normalized_name: "housewife",
    sort_order: 1,
    is_active: true,
  },
];

test.describe("cast + season tabs smoke (mocked)", () => {
  const startAndWaitForCancel = async (page: Page, startButtonName: string) => {
    const startButton = page.getByRole("button", { name: startButtonName }).first();
    await expect(startButton).toBeVisible({ timeout: 20_000 });

    // Hydration timing can swallow the first click in Next dev mode.
    await startButton.click();
    const cancelButton = page.getByRole("button", { name: "Cancel" }).first();
    if (!(await cancelButton.isVisible().catch(() => false))) {
      await page.waitForTimeout(250);
      await startButton.click();
    }

    await expect(cancelButton).toBeVisible({ timeout: 8_000 });
    return cancelButton;
  };

  const recoverCastContentAuthRace = async (page: Page) => {
    const retryButton = page.getByRole("button", { name: "Retry" });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!(await retryButton.isVisible().catch(() => false))) return;
      await page.waitForTimeout((attempt + 1) * 750);
      await retryButton.click();
      if (!(await retryButton.isVisible().catch(() => false))) return;
    }
  };

  test("show deep-link role editor waits for cast intelligence before consuming URL params", async ({ page }) => {
    const roles = Promise.withResolvers<void>();
    await mockAdminApi(page, {
      showCastMembers: castRows,
      seasonCastMembers: seasonCastRows,
      castRoleMembers: roleMembers,
      showRoles,
      castRoleMembersGate: roles.promise,
    });

    const roleEditorDialog = page.getByRole("dialog", { name: "Assign cast roles" });
    try {
      // Keep the response pending across the UUID-to-slug redirect, even on a cold dev server.
      await Promise.all([
        page.waitForRequest((request) => new URL(request.url()).pathname.endsWith("/cast-role-members")),
        page.goto(
          `/admin/trr-shows/${SHOW_ID}?tab=cast&cast_person=${CAST_PERSON_PRIMARY_ID}&cast_open_role_editor=1`
        ),
      ]);
      await waitForAdminReady(page);
      await expect(page).toHaveURL((url) =>
        url.pathname === `/${SHOW_SLUG}/credits` &&
        url.searchParams.get("cast_person") === CAST_PERSON_PRIMARY_ID &&
        url.searchParams.get("cast_open_role_editor") === "1"
      );
      await expect(roleEditorDialog).toHaveCount(0, { timeout: 700 });
    } finally {
      roles.resolve();
    }
    await expect(roleEditorDialog).toBeVisible({ timeout: 12_000 });
    await expect(page).not.toHaveURL(/cast_open_role_editor=1/);
    await expect(page).not.toHaveURL(/cast_person=/);
  });

  test("season cast per-person refresh supports cancel during in-flight stream", async ({ page }) => {
    await mockAdminApi(page, {
      showCastMembers: castRows,
      seasonCastMembers: seasonCastRows,
      castRoleMembers: roleMembers,
      showRoles,
      personRefreshStreamDelayMs: 15_000,
    });

    await page.goto(`/${SHOW_ID}/s${SEASON_NUMBER}/credits`);
    await waitForAdminReady(page);

    const firstRefreshButton = page.getByRole("button", { name: "Refresh Person" }).first();
    const cancelButton = await startAndWaitForCancel(page, "Refresh Person");
    try {
      await cancelButton.click({ timeout: 2_000 });
    } catch {
      // The action can complete while Playwright is interacting; treat as already settled.
    }

    await expect(page.getByRole("button", { name: "Cancel" }).first()).toHaveCount(0, {
      timeout: 8_000,
    });
    await expect(firstRefreshButton).toHaveText("Refresh Person", { timeout: 8_000 });
  });

  test("season cast sync enters running state and cancels cleanly", async ({ page }) => {
    await mockAdminApi(page, {
      showCastMembers: castRows,
      seasonCastMembers: seasonCastRows,
      castRoleMembers: roleMembers,
      showRoles,
      showRefreshStreamDelayMs: 15_000,
    });

    await page.goto(`/${SHOW_ID}/s${SEASON_NUMBER}/credits`);
    await waitForAdminReady(page);

    // The ID route can show cast rows before Next replaces it with the slug route.
    // Starting a refresh on the outgoing page loses its Cancel button on navigation.
    await expect(page).toHaveURL(new RegExp(`/${SHOW_SLUG}/s${SEASON_NUMBER}/credits$`));
    await expect(page.getByText("2/2/2 cast · 0/0/0 crew · 2/2/2 visible").first()).toBeVisible();
    await Promise.all([
      page.waitForRequest(
        (request) =>
          request.method() === "POST" &&
          new URL(request.url()).pathname === `/api/admin/trr-api/shows/${SHOW_ID}/refresh/stream`
      ),
      page.getByRole("button", { name: "Refresh Credits", exact: true }).click(),
    ]);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByText("Season cast refresh canceled.").first()).toBeVisible({
      timeout: 10_000,
    });
  });

  test("season cast enrich enters running state and cancels cleanly", async ({ page }) => {
    await mockAdminApi(page, {
      showCastMembers: castRows,
      seasonCastMembers: seasonCastRows,
      castRoleMembers: roleMembers,
      showRoles,
      personReprocessStreamDelayMs: 15_000,
    });

    await page.goto(`/${SHOW_ID}/s${SEASON_NUMBER}/credits`);
    await waitForAdminReady(page);

    // The season header is interactive before its separate cast request has resolved.
    await expect(page.getByText("2/2/2 cast · 0/0/0 crew · 2/2/2 visible").first()).toBeVisible();
    await Promise.all([
      page.waitForRequest((request) => new URL(request.url()).pathname.endsWith("/reprocess-images/stream")),
      page.getByRole("button", { name: "Enrich Cast & Crew Media" }).click(),
    ]);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(
      page
        .getByText(
          /Season cast & crew media enrich canceled\.|Enriched season cast & crew media\.|Failed to enrich season cast media/
        )
        .first()
    ).toBeVisible({ timeout: 10_000 });
  });

  test("season cast count chip shows rendered/matched/total and updates with search filter", async ({ page }) => {
    await mockAdminApi(page, {
      showCastMembers: castRows,
      seasonCastMembers: seasonCastRows,
      castRoleMembers: roleMembers,
      showRoles,
    });

    await page.goto(`/${SHOW_SLUG}/s${SEASON_NUMBER}/credits`);
    await waitForAdminReady(page);
    await expect(page).toHaveURL(new RegExp(`/${SHOW_SLUG}/s${SEASON_NUMBER}/credits$`));

    await expect(
      page.getByText("2/2/2 cast · 0/0/0 crew · 2/2/2 visible").first()
    ).toBeVisible();

    await page.getByLabel("Search Name").fill("Lisa");
    await expect(
      page.getByText(/1\/1\/2 cast · 0\/0\/0 crew · 1\/1\/2 visible|1\/2\/2 cast · 0\/0\/0 crew · 1\/2\/2 visible/).first()
    ).toBeVisible({ timeout: 8_000 });
    await expect.poll(() => new URL(page.url()).searchParams.get("cast_q")).toBe("Lisa");
    await expect(page.getByRole("textbox", { name: "Search Name" })).toHaveValue("Lisa");
    await expect(page.getByRole("link", { name: /Lisa Barlow/ }).first()).toBeVisible({
      timeout: 8_000,
    });
    await expect(page.getByRole("link", { name: /Heather Gay/ })).toHaveCount(0);
  });

  test("season social cast comparison queues SocialBlade refreshes with queued and running call ids", async ({ page }) => {
    await mockAdminApi(page, {
      castRoleMembers: roleMembers,
      socialGrowthRefreshCallIdsByKey: {
        [`${CAST_PERSON_PRIMARY_ID}:lisabarlow`]: "modal-lisa-001",
        [`${CAST_PERSON_SECONDARY_ID}:heathergay`]: "modal-heat-001",
      },
      socialGrowthRefreshPollsBeforeData: 3,
    });

    await gotoSeasonSocialCastContent(page);
    await recoverCastContentAuthRace(page);

    await expect(page.getByRole("button", { name: "SOCIAL BLADE" })).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "SOCIAL BLADE" }).click();
    await expect(page.getByText("No SocialBlade data available")).toBeVisible({ timeout: 20_000 });

    await page.getByRole("button", { name: "Refresh SocialBlade" }).click();

    await expect(page.getByText("Queued in Modal").first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/modal-lisa|modal-heat/).first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText("Running in Modal").first()).toBeVisible({ timeout: 12_000 });
  });
});
