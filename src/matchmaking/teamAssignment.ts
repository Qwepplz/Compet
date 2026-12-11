import type { BotCandidate } from "../bots/botCatalog.js";
import type { BotRosterTeam } from "../bots/botRosterParser.js";
import type { GameSide, MatchParticipant, MatchTeam } from "./types.js";

const STEAM64_ACCOUNT_ID_OFFSET = 76561197960265728n;
const PRO_BOT_SELECTION_CHANCE = 0.6;

export interface PartySnapshot {
  id: string;
  memberAccountIds: string[];
}

export interface AssignTeamsInput {
  forcedBalance?: boolean;
  humans: MatchParticipant[];
  parties: PartySnapshot[];
  botCandidates: BotCandidate[];
  botRosters?: BotRosterTeam[];
  random?: () => number;
}

export interface AssignTeamsResult {
  teamA: MatchTeam;
  teamB: MatchTeam;
  selectedBots: BotCandidate[];
}

export const DEV_PRO_TEAMMATES = ["flameZ", "ZywOo", "KSCERATO", "donk", "frozen"] as const;

export interface AssignDevTeamsInput {
  humans: MatchParticipant[];
  botCandidates: BotCandidate[];
  botRosters: BotRosterTeam[];
  random?: () => number;
}

export function assignDevTeams(input: AssignDevTeamsInput): AssignTeamsResult {
  const random = input.random ?? Math.random;
  const teamARoster = requireDevRoster(input.botRosters, "c_vita");
  const teamBRoster = requireDevRoster(input.botRosters, "c_fal");

  const allyHumans = input.humans;
  const proSlots = 5 - allyHumans.length;
  const proTeammates = shuffle(DEV_PRO_TEAMMATES, random)
    .slice(0, proSlots)
    .map((name) => {
      const candidate = findCandidateByName(input.botCandidates, name);
      if (!candidate) throw new Error(`dev mode requires bot profile "${name}" in botprofile.db`);
      return candidate;
    });

  const fairCandidates = shuffle(
    input.botCandidates.filter((candidate) => isFairBotCandidate(candidate)),
    random,
  );
  if (fairCandidates.length < 5) {
    throw new Error(`dev mode requires at least 5 Fair-template bots, got ${fairCandidates.length}`);
  }
  const enemyBots = fairCandidates.slice(0, 5);

  const usedBotIds = new Set<string>();
  const humanIds = new Set(allyHumans.map((human) => human.id));
  const proNames = new Set(DEV_PRO_TEAMMATES.map(normalizeBotName));
  const allyParticipants: MatchParticipant[] = [
    ...allyHumans,
    ...proTeammates.map((candidate) => toBotParticipant(candidate, humanIds, usedBotIds, proNames)),
  ];
  const enemyParticipants = enemyBots.map((candidate) => toBotParticipant(candidate, humanIds, usedBotIds, new Set()));

  const allySide: GameSide = random() < 0.5 ? "t" : "ct";
  const allyTeam = createTeam("teamA", allySide, teamARoster, allyParticipants, random);
  const enemyTeam = createTeam("teamB", allySide === "t" ? "ct" : "t", teamBRoster, enemyParticipants, random);

  return { teamA: allyTeam, teamB: enemyTeam, selectedBots: [...proTeammates, ...enemyBots] };
}

function requireDevRoster(botRosters: readonly BotRosterTeam[], logo: "c_vita" | "c_fal"): PickedTeamRoster {
  const roster = botRosters.find((candidate) => candidate.logo === logo);
  const name = roster?.name.trim();
  const logoImage = roster?.logoImage?.trim();
  if (!roster || !name || !logoImage || !/^data:[^,]*,.+$/u.test(logoImage)) {
    throw new Error(`dev mode requires team roster "${logo}" with non-empty name and logo image`);
  }

  return { name, logo, logoImage };
}

function findCandidateByName(candidates: readonly BotCandidate[], name: string): BotCandidate | undefined {
  const exact = candidates.find((candidate) => candidate.name === name);
  if (exact) return exact;
  const normalized = name.toLowerCase();
  const matches = candidates.filter((candidate) => candidate.name.toLowerCase() === normalized);
  return matches.length === 1 ? matches[0] : undefined;
}

function isFairBotCandidate(candidate: BotCandidate): boolean {
  return candidate.templates.some((template) => template.trim().toLowerCase() === "fair");
}

interface PickedTeamRoster {
  name: string;
  logo?: string;
  logoImage?: string;
}

export function assignTeams(input: AssignTeamsInput): AssignTeamsResult {
  const random = input.random ?? Math.random;
  const shuffledHumans = shuffle(input.humans, random).slice(0, 10);
  const botCount = 10 - shuffledHumans.length;

  if (input.botCandidates.length < botCount) {
    throw new Error(`Not enough bot candidates to assign fixed 5v5 teams: need ${botCount}, got ${input.botCandidates.length}`);
  }

  const proBotNames = buildProBotNames(input.botRosters);
  const selectedBots = selectBotCandidates(input.botCandidates, botCount, proBotNames, random);
  const humanIds = new Set(shuffledHumans.map((human) => human.id));
  const buildBotParticipants = () => {
    const usedBotIds = new Set<string>();
    return selectedBots.map((candidate) => toBotParticipant(candidate, humanIds, usedBotIds, proBotNames));
  };

  const forcedBalance = input.forcedBalance ?? false;
  let participants = forcedBalance ? undefined : distributeParticipants(shuffledHumans, buildBotParticipants(), random);
  if (!participants || !hasAllowedBotMix(participants.slice(0, 5)) || !hasAllowedBotMix(participants.slice(5))) {
    const proBots = input.botCandidates.filter((candidate) => isProBotCandidate(candidate, proBotNames)).length;
    const initialProCount = selectedBots.filter((candidate) => isProBotCandidate(candidate, proBotNames)).length;
    const supply = { proBots, regularBots: input.botCandidates.length - proBots };
    const [teamA, teamB] = pickTeamCompositions(shuffledHumans.length, supply, initialProCount, forcedBalance, random);
    adjustSelectedBots(selectedBots, input.botCandidates, teamA.proBots + teamB.proBots, proBotNames, random);
    participants = distributeByComposition(shuffledHumans, buildBotParticipants(), teamA, random);
  }

  const [teamARoster, teamBRoster] = pickTeamRosters(input.botRosters, random);

  return {
    teamA: createTeam("teamA", "t", teamARoster, participants.slice(0, 5), random),
    teamB: createTeam("teamB", "ct", teamBRoster, participants.slice(5, 10), random),
    selectedBots,
  };
}

function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const shuffled = [...items];

  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = randomIndex(index + 1, random);
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }

  return shuffled;
}

function randomIndex(maxExclusive: number, random: () => number): number {
  const index = Math.floor(random() * maxExclusive);
  return Math.min(Math.max(index, 0), maxExclusive - 1);
}

function pickTeamRosters(botRosters: readonly BotRosterTeam[] | undefined, random: () => number): [PickedTeamRoster, PickedTeamRoster] {
  const rosterByName = new Map<string, PickedTeamRoster>();
  for (const roster of botRosters ?? []) {
    const name = roster.name.trim();
    if (name && !rosterByName.has(name)) {
      rosterByName.set(name, {
        name,
        ...(roster.logo ? { logo: roster.logo } : {}),
        ...(roster.logoImage ? { logoImage: roster.logoImage } : {}),
      });
    }
  }

  const selected = shuffle([...rosterByName.values()], random).slice(0, 2);
  const teamA = selected[0] ?? { name: "Team A" };
  const teamB = selected[1] ?? { name: teamA.name === "Team B" ? "Team A" : "Team B" };
  return [teamA, teamB];
}

function buildProBotNames(botRosters: readonly BotRosterTeam[] | undefined): ReadonlySet<string> {
  return new Set((botRosters ?? []).flatMap((roster) => roster.players.map(normalizeBotName)).filter(Boolean));
}

function selectBotCandidates(
  candidates: readonly BotCandidate[],
  count: number,
  proBotNames: ReadonlySet<string>,
  random: () => number,
): BotCandidate[] {
  const regularCandidates: BotCandidate[] = [];
  const proCandidates: BotCandidate[] = [];
  for (const candidate of shuffle(candidates, random)) {
    if (isProBotCandidate(candidate, proBotNames)) {
      proCandidates.push(candidate);
    } else {
      regularCandidates.push(candidate);
    }
  }
  const regularCandidateCount = regularCandidates.length;

  const selected: BotCandidate[] = [];
  for (let slot = 0; slot < count; slot += 1) {
    const preferPro = random() < PRO_BOT_SELECTION_CHANCE;
    const preferred = preferPro ? proCandidates : regularCandidates;
    const fallback = preferPro ? regularCandidates : proCandidates;
    const candidate = preferred.shift() ?? fallback.shift();
    if (candidate) selected.push(candidate);
  }

  ensureMinimumRegularBotCandidates(selected, regularCandidates, Math.min(2, count, regularCandidateCount), proBotNames);
  return selected;
}

function ensureMinimumRegularBotCandidates(
  selected: BotCandidate[],
  regularCandidates: BotCandidate[],
  minRegularBots: number,
  proBotNames: ReadonlySet<string>,
): void {
  while (selected.filter((candidate) => !isProBotCandidate(candidate, proBotNames)).length < minRegularBots && regularCandidates.length > 0) {
    const proIndex = selected.findIndex((candidate) => isProBotCandidate(candidate, proBotNames));
    if (proIndex < 0) return;
    const replacement = regularCandidates.shift();
    if (!replacement) return;
    selected[proIndex] = replacement;
  }
}

interface TeamComposition {
  humans: number;
  proBots: number;
  regularBots: number;
}

function isAllowedProBotCount(botSlots: number, proCount: number): boolean {
  const minProCount = botSlots >= 2 ? 1 : 0;
  return proCount >= minProCount && proCount <= Math.max(0, botSlots - 1);
}

function hasAllowedBotMix(participants: readonly MatchParticipant[]): boolean {
  const bots = participants.filter((participant) => participant.kind === "bot");
  return isAllowedProBotCount(bots.length, bots.filter((bot) => bot.botCategory === "pro").length);
}

function pickTeamCompositions(
  humanCount: number,
  supply: { proBots: number; regularBots: number },
  initialProCount: number,
  forcedBalance: boolean,
  random: () => number,
): [TeamComposition, TeamComposition] {
  const requireRegularOnBothTeams = forcedBalance || (10 - humanCount >= 2 && supply.regularBots >= 2);
  const legal: [TeamComposition, TeamComposition][] = [];
  for (let humansA = Math.max(0, humanCount - 5); humansA <= Math.min(5, humanCount); humansA += 1) {
    const humansB = humanCount - humansA;
    const botSlotsA = 5 - humansA;
    const botSlotsB = 5 - humansB;
    for (let proBotsA = 0; proBotsA <= botSlotsA; proBotsA += 1) {
      if (!isAllowedProBotCount(botSlotsA, proBotsA)) continue;
      const regularBotsA = botSlotsA - proBotsA;
      for (let proBotsB = 0; proBotsB <= botSlotsB; proBotsB += 1) {
        if (!isAllowedProBotCount(botSlotsB, proBotsB)) continue;
        const regularBotsB = botSlotsB - proBotsB;
        if (proBotsA + proBotsB > supply.proBots || regularBotsA + regularBotsB > supply.regularBots) continue;
        if (requireRegularOnBothTeams && (regularBotsA === 0 || regularBotsB === 0)) continue;
        if (forcedBalance && regularBotsA !== regularBotsB) continue;
        legal.push([
          { humans: humansA, proBots: proBotsA, regularBots: regularBotsA },
          { humans: humansB, proBots: proBotsB, regularBots: regularBotsB },
        ]);
      }
    }
  }

  if (legal.length === 0) {
    throw new Error(forcedBalance
      ? "Cannot assign balanced fixed 5v5 teams"
      : "Cannot assign fixed 5v5 teams with required bot types");
  }
  const distance = ([teamA, teamB]: [TeamComposition, TeamComposition]) =>
    Math.abs(teamA.proBots + teamB.proBots - initialProCount);
  const minDistance = Math.min(...legal.map(distance));
  const closest = legal.filter((teams) => distance(teams) === minDistance);
  return closest.length === 1 ? closest[0]! : closest[randomIndex(closest.length, random)]!;
}

function adjustSelectedBots(
  selected: BotCandidate[],
  candidates: readonly BotCandidate[],
  targetProCount: number,
  proBotNames: ReadonlySet<string>,
  random: () => number,
): void {
  const initialProCount = selected.filter((candidate) => isProBotCandidate(candidate, proBotNames)).length;
  let remaining = Math.abs(targetProCount - initialProCount);
  if (remaining === 0) return;

  const removePro = targetProCount < initialProCount;
  const replacements = shuffle(candidates.filter((candidate) =>
    !selected.includes(candidate) && isProBotCandidate(candidate, proBotNames) !== removePro), random);
  for (let index = 0; index < selected.length && remaining > 0; index += 1) {
    if (isProBotCandidate(selected[index]!, proBotNames) !== removePro) continue;
    selected[index] = replacements.shift()!;
    remaining -= 1;
  }
}

function distributeByComposition(
  humans: readonly MatchParticipant[],
  bots: readonly MatchParticipant[],
  teamAComposition: TeamComposition,
  random: () => number,
): MatchParticipant[] {
  const proBots = shuffle(bots.filter((bot) => bot.botCategory === "pro"), random);
  const regularBots = shuffle(bots.filter(isRegularBot), random);
  const { humans: humanCount, proBots: proCount, regularBots: regularCount } = teamAComposition;
  const teamA = shuffle([
    ...humans.slice(0, humanCount),
    ...proBots.slice(0, proCount),
    ...regularBots.slice(0, regularCount),
  ], random);
  const teamB = shuffle([
    ...humans.slice(humanCount),
    ...proBots.slice(proCount),
    ...regularBots.slice(regularCount),
  ], random);
  return [...teamA, ...teamB];
}

function distributeParticipants(
  humans: readonly MatchParticipant[],
  bots: readonly MatchParticipant[],
  random: () => number,
): MatchParticipant[] {
  return ensureRegularBotPerTeam(shuffle([...humans, ...bots], random));
}

function ensureRegularBotPerTeam(participants: MatchParticipant[]): MatchParticipant[] {
  const next = [...participants];
  ensureRegularBotInSlice(next, 0, 5, 5, 10);
  ensureRegularBotInSlice(next, 5, 10, 0, 5);
  return next;
}

function ensureRegularBotInSlice(
  participants: MatchParticipant[],
  start: number,
  end: number,
  donorStart: number,
  donorEnd: number,
): void {
  if (participants.slice(start, end).some(isRegularBot)) return;
  const donorRegulars = participants
    .slice(donorStart, donorEnd)
    .map((participant, index) => ({ participant, index: donorStart + index }))
    .filter(({ participant }) => isRegularBot(participant));
  if (donorRegulars.length < 2) return;

  const targetIndex = participants.slice(start, end).findIndex((participant) => !isRegularBot(participant));
  if (targetIndex < 0) return;
  const absoluteTargetIndex = start + targetIndex;
  const donorIndex = donorRegulars[0].index;
  [participants[absoluteTargetIndex], participants[donorIndex]] = [participants[donorIndex], participants[absoluteTargetIndex]];
}

function isRegularBot(participant: MatchParticipant): boolean {
  return participant.kind === "bot" && participant.botCategory !== "pro";
}

function isProBotCandidate(candidate: BotCandidate, proBotNames: ReadonlySet<string>): boolean {
  return proBotNames.has(normalizeBotName(candidate.name)) || hasProProfileTemplate(candidate);
}

function hasProProfileTemplate(candidate: BotCandidate): boolean {
  return candidate.templates.some((template) => template.trim().toLowerCase().startsWith("pro"));
}

function normalizeBotName(name: string): string {
  return name.trim().toLowerCase();
}

function steamAccountIdToSteam64(steamAccountId: number | undefined): string | undefined {
  if (steamAccountId === undefined) return undefined;
  if (!Number.isSafeInteger(steamAccountId) || steamAccountId < 0) return undefined;
  return (STEAM64_ACCOUNT_ID_OFFSET + BigInt(steamAccountId)).toString();
}

function toBotParticipant(
  candidate: BotCandidate,
  humanIds: ReadonlySet<string>,
  usedBotIds: Set<string>,
  proBotNames: ReadonlySet<string>,
): MatchParticipant {
  const baseId = `bot:${candidate.name}`;
  let id = baseId;
  let suffix = 1;

  while (humanIds.has(id) || usedBotIds.has(id)) {
    id = `${baseId}:${suffix++}`;
  }

  usedBotIds.add(id);
  const steam64 = steamAccountIdToSteam64(candidate.steamAccountId);
  const isProBot = isProBotCandidate(candidate, proBotNames);

  return {
    id,
    kind: "bot",
    displayName: candidate.name,
    botProfileName: candidate.name,
    ...(steam64 ? { steam64 } : {}),
    ...(isProBot ? { botCategory: "pro" as const } : {}),
  };
}

function createTeam(id: "teamA" | "teamB", gameSide: "t" | "ct", roster: PickedTeamRoster, participants: MatchParticipant[], random: () => number): MatchTeam {
  return {
    id,
    gameSide,
    name: roster.name,
    ...(roster.logo ? { logo: roster.logo } : {}),
    ...(roster.logoImage ? { logoImage: roster.logoImage } : {}),
    participants: markCaptain(participants, random),
  };
}

function markCaptain(participants: MatchParticipant[], random: () => number): MatchParticipant[] {
  const candidates = participants.filter((participant) => participant.kind === "human" && participant.accountId);
  const captainPool = candidates.length > 0 ? candidates : participants;
  const captainId = captainPool[randomIndex(captainPool.length, random)]?.id;

  return participants.map((participant) => {
    const { isCaptain: _isCaptain, ...rest } = participant;
    return participant.id === captainId ? { ...rest, isCaptain: true } : rest;
  });
}
