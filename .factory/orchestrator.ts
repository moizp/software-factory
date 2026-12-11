import {
  WorkflowState,
  Phase,
  Usage,
  createWorkflowState,
  saveWorkflowState,
  updatePhase,
  addArtifact,
  addNote
} from './state';
import { GitHubAPI } from './github-integration';
import { Logger } from './logger';
import { STAGES, Stage, AgentName, AGENT_NAMES, agentFilePath } from './pipeline';
import { validateContract, normalizeResponse, stubPayload, ContractContext } from './contracts';
import { compactArtifacts, describePack, packContext, restrictToInputs } from './context';
import { loadModel, modelCheck, modelFile, modelForAgents, modelRequirement, renderModelLine, touchedByPlan } from './model';
import { languageFile, languageForAgents, languageHits, loadLanguage, renderLanguageLine, requireLanguage } from './language';
import { characterFile, characterForAgents, loadCharacter, renderCharacterLine, requireCharacter } from './character';
import { loadLookFeel, lookFeelFile, lookFeelForAgents, renderLookFeelLine, requireLookFeel } from './lookfeel';
import { loadMission, missionForAgents, parseDeclaration, renderMissionLine, requireMission, missionFile } from './mission';
import { renderStackLine, loadStack, stackForAgents } from './stack';
import { loadUiRules, uiRulesForAgents } from './uirules';
import { saveHandoff } from './handoff';
import { contextBudget } from './prompts';
import { HumanRequest, answersFor, newExchange, parseRequest, pendingExchange, questionLimit, questionsAsked } from './human';
import { messageForAgent, MAX_MESSAGE } from './notice/board';
import { NoticeHook, noticeHookFor } from './notice/hook';
import { wikiDraftsDir } from './paths';
import { renderAlignmentDrafts, writeDrafts } from './wiki-drafts';
import { CONCEPT_INTENT, CONCEPT_PHASE, conceptReview, consumeConceptChanges, parseConcept, renderConceptSummary } from './concept';
import {
  PLAN_INTENT, PLAN_PHASE, automatedChecks, builtPaths, consumePlanChanges, parsePlan, planDeviations, planReview,
  renderDeviations, renderPlanSummary, planFiles
} from './plan';
import { FailureMarker, addUsage, classifyFailure, maxRepairs, trimProblem, withRepair } from './repair';
import { Policy, Decision, evaluatePolicy, loadPolicy } from './policy-engine';
import { Board, evaluateWip, loadBoardIfPresent } from './board';
import * as fs from 'fs';
import * as path from 'path';

interface AgentResponse {
  phase: Phase;
  valid: boolean;
  output?: Record<string, unknown>;
  error?: string;
  artifacts?: Array<{
    type: string;
    content: Record<string, unknown>;
  }>;
  usage?: Usage;
  failure?: FailureMarker;
  /** A typed question for a person; honoured only together with valid: false. */
  needs_human?: unknown;
  /** Messages for other runs, posted on their pull request or issue by the orchestrator (the agent has no tools). */
  board_messages?: unknown;
}

type AgentInvoker = (
  state: WorkflowState,
  agentName: string,
  input: Record<string, unknown>
) => Promise<AgentResponse>;

interface RetryConfig {
  maxRetries: number;
  backoffMs: number;
}

interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

class AgentResponseValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentResponseValidationError';
  }
}

function validateAgentResponse(response: AgentResponse, expectedPhase: string, context: ContractContext = {}): void {
  if (!response || typeof response !== 'object') {
    throw new AgentResponseValidationError(`Invalid agent response from ${expectedPhase}: not an object`);
  }

  const errors = validateContract(response, expectedPhase, context);
  if (errors.length > 0) {
    throw new AgentResponseValidationError(
      `Invalid agent response from ${expectedPhase}:\n  ${errors.join('\n  ')}`
    );
  }
}

export class FactoryOrchestrator {
  private invokeAgent: AgentInvoker;
  private verbose: boolean;
  private githubAPI: GitHubAPI | null;
  private prNumber: number | null = null;
  private retryConfig: RetryConfig;
  private logger: Logger;
  /** Notes about shortened inputs, added to the workflow state after the stage that used them. */
  private contextNotes: string[] = [];

  /** The notice board, for the run in progress. Null when the board is off. */
  private notice: NoticeHook | null = null;
  /** What other runs said to this one, read before the stage in progress and deleted once the stage has seen it. */
  private mail: { messages: Parameters<typeof messageForAgent>[0][]; ack(): void } | null = null;
  private noticeFor: (workflowId: string) => NoticeHook | null;

  constructor(invokeAgent: AgentInvoker, verbose: boolean = false, githubToken?: string, retryConfig?: Partial<RetryConfig>, noticeFor?: (workflowId: string) => NoticeHook | null) {
    this.noticeFor = noticeFor ?? (id => noticeHookFor(id, process.env, m => this.logger.warn(m)));
    this.invokeAgent = invokeAgent;
    this.verbose = verbose;
    try {
      this.githubAPI = new GitHubAPI(githubToken);
    } catch {
      this.githubAPI = null;
    }
    this.retryConfig = {
      maxRetries: 3,
      backoffMs: 1000,
      ...retryConfig
    };

    this.logger = new Logger(undefined, verbose ? 'DEBUG' : 'INFO');
  }

  private async sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private isTransientError(error: Error): boolean {
    const message = error.message.toLowerCase();
    return message.includes('timeout') ||
           message.includes('econnrefused') ||
           message.includes('enotfound') ||
           message.includes('network');
  }

  private async retryWithBackoff<T>(
    operation: () => Promise<T>,
    operationName: string
  ): Promise<T> {
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.retryConfig.maxRetries; attempt++) {
      try {
        this.logger.info(`Attempting ${operationName} (attempt ${attempt}/${this.retryConfig.maxRetries})`);
        return await operation();
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        if (!this.isTransientError(lastError)) {
          throw lastError;
        }

        if (attempt < this.retryConfig.maxRetries) {
          const backoffMs = this.retryConfig.backoffMs * Math.pow(2, attempt - 1);
          this.logger.warn(`Transient error in ${operationName}: ${lastError.message}. Retrying in ${backoffMs}ms...`);
          await this.sleep(backoffMs);
        }
      }
    }

    throw lastError || new Error(`${operationName} failed after ${this.retryConfig.maxRetries} retries`);
  }

  /**
   * Calls the agent and checks its reply against the contract. If the reply is unusable (not readable JSON, or it
   * breaks the contract) the agent is asked again, up to FACTORY_MAX_REPAIRS times, with a short note of what was
   * wrong. A reply where the agent itself declines (valid: false with a reason) is returned as is. Usage from every
   * attempt is added up, so re-asks count against the token budget.
   */
  private async invokeAndValidate(
    state: WorkflowState,
    phase: Phase,
    agentName: string,
    input: Record<string, unknown>
  ): Promise<{ response: AgentResponse; validationError: string | null; attempts: number }> {
    const allowed = maxRepairs();
    let usage: Usage | undefined;
    let current = input;

    for (let attempts = 1; ; attempts++) {
      const raw = await this.retryWithBackoff(
        () => this.invokeAgent(state, agentName, current),
        `phase ${phase}`
      );
      usage = addUsage(usage, raw?.usage);
      const response = raw && attempts > 1 ? { ...raw, usage } : raw;

      let validationError: string | null = null;
      try {
        validateAgentResponse(response, agentName, {
          ...(state.mission ? { mission: state.mission, declared: parseDeclaration(state.issueBrief) } : {}),
          ...(state.lookfeel ? { lookfeel: state.lookfeel } : {}),
          ...(state.character ? { character: state.character } : {}),
          ...(state.uiRules ? { uiRules: true } : {}),
          ...(state.model ? { model: state.model, touchedInvariants: this.touchedInvariants(state) } : {}),
          ...(this.conceptIds(state) ? { conceptIds: this.conceptIds(state) } : {})
        });
      } catch (error) {
        validationError = error instanceof Error ? error.message : String(error);
      }
      // A question for a person must be well formed, or the agent is asked to fix it like any other bad reply.
      if (validationError === null && response && response.valid === false && response.needs_human !== undefined) {
        const parsed = parseRequest(response.needs_human);
        if (!parsed.ok) validationError = `needs_human is not valid: ${parsed.error}`;
      }

      const verdict = classifyFailure(response, validationError);
      if (verdict.kind !== 'repairable') {
        if (validationError === null) this.sendBoardMessages(response, agentName);
        return { response, validationError, attempts };
      }
      if (attempts > allowed) {
        // Still unusable after every allowed re-ask: report it as a failed reply, with the number of tries.
        return { response, validationError: verdict.problem, attempts };
      }
      this.logger.warn(`Phase ${phase}: reply rejected (${trimProblem(verdict.problem, 160)}). Asking again (${attempts}/${allowed}).`);
      current = withRepair(input, attempts, verdict.problem);
    }
  }

  /**
   * Posts the messages an accepted reply asks for. The agent has no tools, so the orchestrator posts them, on the
   * recipient's pull request or issue. A malformed message is dropped, never a reason to re-ask: a note to another run
   * is not part of the contract.
   */
  private sendBoardMessages(response: AgentResponse, agentName: string): void {
    const raw = response?.board_messages;
    if (!this.notice || !Array.isArray(raw)) return;
    const valid = raw.slice(0, 5).filter((m): m is { to: string; text: string } => !!m && typeof (m as { to?: unknown }).to === 'string' && typeof (m as { text?: unknown }).text === 'string');
    const sent = valid.length ? this.notice.send(valid.map(m => ({ to: m.to, text: m.text.slice(0, MAX_MESSAGE) }))) : 0;
    if (raw.length) this.logger.info(`${agentName} asked to send ${raw.length} message(s) to other runs; ${sent} posted`);
  }

  /** The agent's question for a person, if it asked one (already checked by invokeAndValidate). */
  private humanRequestFrom(response: AgentResponse): HumanRequest | null {
    if (!response || response.valid !== false || response.needs_human === undefined) return null;
    const parsed = parseRequest(response.needs_human);
    return parsed.ok ? parsed.request : null;
  }

  /**
   * Records a question and pauses. The phase's gate stays invalid so that resuming runs it again, now with the answer.
   * An agent that keeps asking is stuck, so after its question limit (3, or 8 for the alignment stage) the phase fails instead.
   */
  private pauseForHuman(state: WorkflowState, phase: Phase, request: HumanRequest, usage?: Usage): WorkflowState {
    const limit = questionLimit(phase);
    if (questionsAsked(state.humanRequests, phase) >= limit) {
      const failed = updatePhase(state, phase, false, undefined, `Asked more than ${limit} questions without finishing`, usage);
      return addNote(failed, `Phase ${phase} kept asking for help and was stopped after ${limit} questions`);
    }
    const exchange = newExchange(phase, request, state.humanRequests);
    let paused = updatePhase(state, phase, false, undefined, `Waiting for a person: ${request.question}`, usage);
    paused = { ...paused, status: 'paused', humanRequests: [...(state.humanRequests ?? []), exchange] };
    return addNote(paused, `Phase ${phase} asked a person (${request.urgency} urgency): ${request.question}`);
  }

  /**
   * Reads the project's MISSION.md into the new workflow. A mission that is there but unusable stops the run: planning
   * against a half-read mission is worse than none. A missing one stops it only when FACTORY_REQUIRE_MISSION is on.
   */
  private attachMission(state: WorkflowState): WorkflowState {
    const load = loadMission();
    if (!load.found) {
      const message = `No mission file at ${missionFile()}: work is not checked against a mission (see .claude/skills/mission.md)`;
      if (requireMission()) return { ...addNote(state, `${message}. FACTORY_REQUIRE_MISSION is on, so the workflow stops here`), status: 'failed' };
      this.logger.warn(message);
      return addNote(state, message);
    }
    if (!load.result.ok) {
      this.logger.error(`Mission file is not usable: ${load.result.errors.join('; ')}`);
      return { ...addNote(state, `Mission file ${load.file} is not usable: ${load.result.errors.join('; ')}`), status: 'failed' };
    }
    let next: WorkflowState = { ...state, mission: load.result.mission };
    next = addNote(next, `Mission loaded: ${renderMissionLine(load.result.mission)}`);
    for (const w of load.result.warnings) next = addNote(next, `Mission advice: ${w}`);
    return next;
  }

  /**
   * Reads the project's CHARACTER.md into the new workflow, checked against the mission when there is one. Like the
   * look and feel, an unusable file stops the run and a missing one only adds a note unless FACTORY_REQUIRE_CHARACTER is on.
   */
  private attachCharacter(state: WorkflowState): WorkflowState {
    const load = loadCharacter(state.mission);
    if (!load.found) {
      const message = `No character file at ${characterFile()}: the product is not built to a declared character (see .claude/skills/character.md)`;
      if (requireCharacter()) return { ...addNote(state, `${message}. FACTORY_REQUIRE_CHARACTER is on, so the workflow stops here`), status: 'failed' };
      this.logger.warn(message);
      return addNote(state, message);
    }
    if (!load.result.ok) {
      this.logger.error(`Character file is not usable: ${load.result.errors.join('; ')}`);
      return { ...addNote(state, `Character file ${load.file} is not usable: ${load.result.errors.join('; ')}`), status: 'failed' };
    }
    let next: WorkflowState = { ...state, character: load.result.character };
    next = addNote(next, `Character loaded: ${renderCharacterLine(load.result.character)}`);
    for (const w of load.result.warnings) next = addNote(next, `Character advice: ${w}`);
    return next;
  }

  /**
   * Reads the stack from project.config.json (SvelteKit and TypeScript when the project declares no frontend). Agents never
   * see the config file, so this is how a declared stack reaches them. It never stops a run.
   */
  /**
   * Checks the domain model before work starts. A project with a user-facing feature must have a current, usable one
   * (see modelRequirement); an unusable model always stops the run. A usable one goes on the state and is handed to the agents that design, build, test and judge the domain.
   */
  private checkModel(state: WorkflowState): WorkflowState {
    const need = modelRequirement(process.cwd(), process.env, !!state.lookfeel || fs.existsSync(lookFeelFile()));
    const load = loadModel(modelFile());
    const stop = (message: string): WorkflowState => ({ ...addNote(state, `${message}. The workflow stops here: ${need.why}`), status: 'failed' });
    if (!load.found) {
      const message = load.reason === 'no-file'
        ? `No domain model: there is no glossary page at ${modelFile()}`
        : `No domain model: ${modelFile()} has no "## Model" section (run /ontology; see .claude/skills/ontology.md)`;
      if (need.required) return stop(message);
      this.logger.warn(message);
      return addNote(state, message);
    }
    if ('skipped' in load) {
      const message = `The domain model in ${load.file} is not used: ${load.skipped}`;
      return need.required ? stop(message) : addNote(state, message);
    }
    if (!load.result.ok) {
      this.logger.error(`Domain model is not usable: ${load.result.errors.join('; ')}`);
      return { ...addNote(state, `The domain model in ${load.file} is not usable: ${load.result.errors.join('; ')}`), status: 'failed' };
    }
    let next: WorkflowState = addNote({ ...state, model: load.result.model }, `Domain model loaded: ${renderModelLine(load.result.model)}`);
    for (const w of load.result.warnings) next = addNote(next, `Domain model advice: ${w}`);
    return next;
  }

  private attachStack(state: WorkflowState): WorkflowState {
    const stack = loadStack();
    return addNote({ ...state, stack }, `Stack: ${renderStackLine(stack)}`);
  }

  /** Reads the standing UI rules (the project's UI-RULES.md, or the factory's). An unusable file is a note, never a stop. */
  private attachUiRules(state: WorkflowState): WorkflowState {
    const load = loadUiRules();
    if ('error' in load) return addNote(state, `UI rules not used: ${load.error}`);
    return addNote({ ...state, uiRules: load.rules }, `UI rules loaded (${load.rules.source}): ${load.rules.rules.length} rules, ${load.rules.checklist.length} checklist items`);
  }

  /**
   * Reads the project's glossary into the new workflow when its Status is "current". A draft glossary is a note, not a
   * rule; an unusable current one stops the run, and a missing one only adds a note unless FACTORY_REQUIRE_LANGUAGE is on.
   */
  private attachLanguage(state: WorkflowState): WorkflowState {
    const load = loadLanguage();
    if (!load.found) {
      const message = `No glossary at ${languageFile()}: people, domain experts and agents have no declared shared vocabulary (see .claude/skills/ubiquitous-language.md)`;
      if (requireLanguage()) return { ...addNote(state, `${message}. FACTORY_REQUIRE_LANGUAGE is on, so the workflow stops here`), status: 'failed' };
      this.logger.warn(message);
      return addNote(state, message);
    }
    if ('skipped' in load) {
      const message = `Glossary ${load.file} is not used: ${load.skipped}`;
      if (requireLanguage()) return { ...addNote(state, `${message}. FACTORY_REQUIRE_LANGUAGE is on, so the workflow stops here`), status: 'failed' };
      return addNote(state, message);
    }
    if (!load.result.ok) {
      this.logger.error(`Glossary is not usable: ${load.result.errors.join('; ')}`);
      return { ...addNote(state, `Glossary ${load.file} is not usable: ${load.result.errors.join('; ')}`), status: 'failed' };
    }
    let next: WorkflowState = { ...state, language: load.result.terms };
    next = addNote(next, `Language loaded: ${renderLanguageLine(load.result.terms)}`);
    for (const w of load.result.warnings) next = addNote(next, `Language advice: ${w}`);
    return next;
  }

  /** Where the work so far uses a word the glossary says to avoid, for the reviewer to judge. Empty without a glossary. */
  private languageCheck(state: WorkflowState): Record<string, unknown> {
    if (!state.language) return {};
    const outputs: Record<string, unknown> = {};
    for (const a of state.artifacts) outputs[a.phase] = [...((outputs[a.phase] as unknown[] | undefined) ?? []), a.content];
    return { languageCheck: { avoid_words_used: languageHits(outputs, state.language) } };
  }

  /**
   * Reads the project's LOOKFEEL.md into the new workflow, checked against the mission when there is one. Like the
   * mission, an unusable file stops the run and a missing one only adds a note unless FACTORY_REQUIRE_LOOKFEEL is on.
   */
  private attachLookFeel(state: WorkflowState): WorkflowState {
    const load = loadLookFeel(state.mission);
    if (!load.found) {
      const message = `No look and feel file at ${lookFeelFile()}: the interface is not built to a declared look, feel and tone (see .claude/skills/look-and-feel.md)`;
      if (requireLookFeel()) return { ...addNote(state, `${message}. FACTORY_REQUIRE_LOOKFEEL is on, so the workflow stops here`), status: 'failed' };
      this.logger.warn(message);
      return addNote(state, message);
    }
    if (!load.result.ok) {
      this.logger.error(`Look and feel file is not usable: ${load.result.errors.join('; ')}`);
      return { ...addNote(state, `Look and feel file ${load.file} is not usable: ${load.result.errors.join('; ')}`), status: 'failed' };
    }
    let next: WorkflowState = { ...state, lookfeel: load.result.lookFeel };
    next = addNote(next, `Look and feel loaded: ${renderLookFeelLine(load.result.lookFeel)}`);
    for (const w of load.result.warnings) next = addNote(next, `Look and feel advice: ${w}`);
    return next;
  }

  private flushContextNotes(state: WorkflowState): WorkflowState {
    const notes = this.contextNotes;
    this.contextNotes = [];
    return notes.reduce((s, n) => addNote(s, n), state);
  }

  /** The alignment stage questions a person before the architect designs. On by default; `FACTORY_ALIGNMENT=0` or `"alignment": false` in the workflow config skips it. The environment wins. */
  private alignmentEnabled(state: WorkflowState): boolean {
    const env = (process.env.FACTORY_ALIGNMENT ?? '').trim().toLowerCase();
    if (/^(0|false|off|no)$/.test(env)) return false;
    if (/^(1|true|on|yes)$/.test(env)) return true;
    return state.config?.alignment !== false;
  }

  /** A person confirms the design concept before the architect starts. On by default; `FACTORY_CONCEPT_APPROVAL=0` or `"concept_approval": false` skips it. */
  private conceptApprovalRequired(state: WorkflowState): boolean {
    const env = (process.env.FACTORY_CONCEPT_APPROVAL ?? '').trim().toLowerCase();
    if (/^(0|false|off|no)$/.test(env)) return false;
    if (/^(1|true|on|yes)$/.test(env)) return true;
    return state.config?.concept_approval !== false;
  }

  /** The concept as the alignment agent returned it, checked again; null when the stage did not run or its concept is unusable. */
  private conceptOf(state: WorkflowState): ReturnType<typeof parseConcept> | null {
    const raw = this.getLatestArtifactByPhase(state, CONCEPT_PHASE)?.design_concept;
    return raw === undefined ? null : parseConcept(raw, state.mission ? { missionIds: state.mission.behaviourChanges.map(c => c.id) } : {});
  }

  /** Writes the dialogue and the decisions of the alignment stage next to the saved state, as draft wiki pages; copying them into the wiki is a person's step. */
  private draftWikiPages(state: WorkflowState): WorkflowState {
    const concept = this.conceptOf(state);
    if (!concept || !concept.ok) return state;
    try {
      const drafts = renderAlignmentDrafts({ workflowId: state.id, brief: state.issueBrief, date: new Date().toISOString().slice(0, 10), concept: concept.concept, exchanges: state.humanRequests });
      writeDrafts(wikiDraftsDir(state.id), drafts);
      const note = `Wiki drafts: the alignment dialogue and ${Object.keys(drafts).length - 1} decision(s) are in ${wikiDraftsDir(state.id)}. Add them to the project's wiki as drafts with: npm run factory:wiki-drafts -- ${state.id} --write`;
      return state.notes.some(n => n.includes('Wiki drafts:')) ? state : addNote(state, note);
    } catch (error) {
      return addNote(state, `Wiki drafts for the alignment stage could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Puts the concept to a person as a question and pauses. "approve" lets the architect start; anything else is changes and the alignment agent runs again with it. */
  private askForConceptApproval(state: WorkflowState): WorkflowState {
    const concept = this.conceptOf(state);
    if (!concept || !concept.ok) {
      const failed = addNote(state, `Concept approval impossible: ${concept ? concept.error : 'there is no concept'}`);
      return { ...failed, status: 'failed' };
    }
    if (questionsAsked(state.humanRequests, CONCEPT_PHASE) >= questionLimit(CONCEPT_PHASE)) {
      const failed = addNote(state, `The design concept was not confirmed after ${questionLimit(CONCEPT_PHASE)} questions and rounds; stopped`);
      return { ...failed, status: 'failed' };
    }
    const exchange = newExchange(CONCEPT_PHASE, {
      intent: CONCEPT_INTENT,
      question: 'Is this the design we are building, or what should change? Answer "approve" to let the architect start.',
      context: renderConceptSummary(concept.concept, 2000),
      urgency: 'medium',
      format: 'free_text'
    }, state.humanRequests);
    this.logger.info(`Workflow ${state.id} paused: waiting for the design concept to be confirmed`);
    const paused: WorkflowState = { ...state, status: 'paused', humanRequests: [...(state.humanRequests ?? []), exchange] };
    return addNote(paused, `Paused: the design concept needs confirming. Answer with: factory answer ${state.id} "approve" (or say what to change)`);
  }

  /**
   * A person approves the plan before anything is built, unless approval is switched off with FACTORY_PLAN_APPROVAL=0
   * or `"plan_approval": false` in the workflow config. The environment wins over the config. People direct, agents execute.
   */
  private planApprovalRequired(state: WorkflowState): boolean {
    const env = (process.env.FACTORY_PLAN_APPROVAL ?? '').trim().toLowerCase();
    if (/^(0|false|off|no)$/.test(env)) return false;
    if (/^(1|true|on|yes)$/.test(env)) return true;
    return state.config?.plan_approval !== false;
  }

  /**
   * Puts the architect's plan to a person as a question and pauses. The answer "approve" lets the build start; anything
   * else is taken as changes to make and the architect runs again with it. Rounds are limited like any other question.
   */
  private askForPlanApproval(state: WorkflowState): WorkflowState {
    const plan = parsePlan(this.getLatestArtifactByPhase(state, PLAN_PHASE)?.implementation_plan, this.planOptions(state));
    if (!plan.ok) {
      const failed = addNote(state, `Plan approval impossible: ${plan.error}`);
      return { ...failed, status: 'failed' };
    }
    if (questionsAsked(state.humanRequests, PLAN_PHASE) >= questionLimit(PLAN_PHASE)) {
      const failed = addNote(state, `The plan was not approved after ${questionLimit(PLAN_PHASE)} rounds of questions; stopped`);
      return { ...failed, status: 'failed' };
    }
    const exchange = newExchange(PLAN_PHASE, {
      intent: PLAN_INTENT,
      question: 'Approve this implementation plan, or say what should change? Answer "approve" to start the build.',
      context: renderPlanSummary(plan.plan, 6000, state.mission, this.conceptIds(state), this.notice ? this.notice.conflicts(planFiles(plan.plan)) : undefined),
      urgency: 'medium',
      format: 'free_text'
    }, state.humanRequests);
    this.logger.info(`Workflow ${state.id} paused: waiting for the plan to be approved`);
    const paused: WorkflowState = { ...state, status: 'paused', humanRequests: [...(state.humanRequests ?? []), exchange] };
    return addNote(paused, `Paused: the implementation plan needs approval. Answer with: factory answer ${state.id} "approve" (or say what to change)`);
  }

  /** The plan's files compared with what the builders produced, as one line for the workflow notes. Null without a plan. */
  private planDeviationNote(state: WorkflowState): string | null {
    const check = this.planCheck(state);
    if (!check) return null;
    return `Plan check: ${renderDeviations(check.deviations)}`;
  }

  /** The behaviour ids (D1, D2 ...) of the design concept a person confirmed; undefined when the alignment stage did not run. */
  private conceptIds(state: WorkflowState): string[] | undefined {
    const concept = this.conceptOf(state);
    return concept && concept.ok ? concept.concept.behaviours.map(b => b.id) : undefined;
  }

  /** What a plan is checked against: the mission, the domain model and the design concept, when the project has them. */
  private planOptions(state: WorkflowState): { mission?: NonNullable<WorkflowState['mission']>; model?: NonNullable<WorkflowState['model']>; conceptIds?: string[] } {
    const ids = this.conceptIds(state);
    return { ...(state.mission ? { mission: state.mission } : {}), ...(state.model ? { model: state.model } : {}), ...(ids ? { conceptIds: ids } : {}) };
  }

  /** Invariant ids the architect's plan touches, for the automation tester's contract. */
  private touchedInvariants(state: WorkflowState): string[] {
    const plan = parsePlan(this.getLatestArtifactByPhase(state, PLAN_PHASE)?.implementation_plan, this.planOptions(state));
    return plan.ok ? touchedByPlan(plan.plan).invariants : [];
  }

  /** For the reviewer, as planCheck is: what the plan touches in the model and which touched invariants have a test. */
  private modelCheck(state: WorkflowState): ReturnType<typeof modelCheck> | null {
    if (!state.model) return null;
    const plan = parsePlan(this.getLatestArtifactByPhase(state, PLAN_PHASE)?.implementation_plan, this.planOptions(state));
    return plan.ok ? modelCheck(plan.plan, this.getLatestArtifactByPhase(state, 'automation-tester')) : null;
  }

  private planCheck(state: WorkflowState): { deviations: ReturnType<typeof planDeviations>; automated_checks: string[] } | null {
    const plan = parsePlan(this.getLatestArtifactByPhase(state, PLAN_PHASE)?.implementation_plan, this.planOptions(state));
    if (!plan.ok) return null;
    const builders: AgentName[] = ['backend-engineer', 'frontend-engineer', 'infrastructure-engineer'];
    const outputs = state.artifacts.filter(a => builders.includes(a.phase as AgentName)).map(a => a.content);
    return { deviations: planDeviations(plan.plan, builtPaths(outputs)), automated_checks: automatedChecks(plan.plan) };
  }

  private validateSetup(): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    // Check required agent files
    const requiredAgents: string[] = [...AGENT_NAMES];

    for (const agent of requiredAgents) {
      const agentPath = agentFilePath(agent);
      if (!fs.existsSync(agentPath)) {
        errors.push(`Missing agent file: ${agentPath}`);
      } else {
        try {
          fs.accessSync(agentPath, fs.constants.R_OK);
        } catch {
          errors.push(`Agent file not readable: ${agentPath}`);
        }
      }
    }

    // Check project.config.json
    const configPath = path.join(process.cwd(), 'project.config.json');
    if (!fs.existsSync(configPath)) {
      errors.push('Missing project.config.json');
    } else {
      try {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        if (!config.mcp_servers) {
          warnings.push('project.config.json missing mcp_servers configuration');
        }
      } catch (error) {
        errors.push('project.config.json contains invalid JSON');
      }
    }

    // Check CLAUDE.md
    const claudeMdPath = path.join(process.cwd(), '.claude', 'CLAUDE.md');
    if (!fs.existsSync(claudeMdPath)) {
      warnings.push('Missing .claude/CLAUDE.md orchestration guide');
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings
    };
  }

  async executeSequentialPhase(
    state: WorkflowState,
    phase: Phase,
    agentName: string,
    input: Record<string, unknown>
  ): Promise<WorkflowState> {
    this.logger.info(`Starting phase: ${phase}`);

    try {
      const checked = await this.invokeAndValidate(state, phase, agentName, input);
      const rawResponse = checked.response;

      // The reply is still unusable after any re-asks
      if (checked.validationError !== null) {
        this.logger.error(`Agent response validation failed for ${agentName}: ${checked.validationError}`);
        const tried = checked.attempts > 1 ? ` (after ${checked.attempts} attempts)` : '';
        return updatePhase(state, phase, false, undefined, `${checked.validationError}${tried}`, rawResponse?.usage);
      }

      const asked = this.humanRequestFrom(rawResponse);
      if (asked) {
        return this.pauseForHuman(state, phase, asked, rawResponse.usage);
      }

      const response = normalizeResponse(rawResponse, agentName);

      let updatedState = updatePhase(
        state,
        phase,
        response.valid,
        response.output,
        response.error,
        response.usage
      );

      if (response.artifacts) {
        for (const artifact of response.artifacts) {
          updatedState = addArtifact(
            updatedState,
            artifact.type,
            artifact.content
          );
        }
      }

      if (checked.attempts > 1) {
        updatedState = addNote(updatedState, `Phase ${phase} needed ${checked.attempts} attempts: the first reply was rejected and the agent was asked again`);
      }

      if (!response.valid) {
        this.logger.info(`Phase ${phase} failed validation`);
        updatedState = addNote(updatedState, `Phase ${phase} failed: ${response.error}`);

        return updatedState;
      }

      this.logger.info(`Phase ${phase} completed successfully`);

      return updatedState;
    } catch (error) {
      this.logger.info(`Phase ${phase} threw error: ${error}`);
      const errorMsg = error instanceof Error ? error.message : String(error);
      const failedState = updatePhase(state, phase, false, undefined, errorMsg);

      return failedState;
    }
  }

  async executeParallelPhases(
    state: WorkflowState,
    phases: Array<{
      phase: Phase;
      agentName: string;
      input: Record<string, unknown>;
    }>
  ): Promise<WorkflowState> {
    this.logger.info(`Starting parallel phases: ${phases.map(p => p.phase).join(', ')}`);

    const results = await Promise.all(
      phases.map(({ phase, agentName, input }) =>
        this.invokeAndValidate(state, phase, agentName, input).catch(error => ({
          response: {
            phase,
            valid: false,
            error: error instanceof Error ? error.message : String(error)
          } as AgentResponse,
          validationError: null as string | null,
          attempts: 1
        }))
      )
    );

    let updatedState = state;

    for (let i = 0; i < results.length; i++) {
      const checked = results[i] as { response: AgentResponse; validationError: string | null; attempts: number };
      const rawResponse = checked.response;
      const { phase } = phases[i];

      // The reply is still unusable after any re-asks
      if (checked.validationError !== null) {
        this.logger.error(`Parallel agent response validation failed for ${phase}: ${checked.validationError}`);
        const tried = checked.attempts > 1 ? ` (after ${checked.attempts} attempts)` : '';
        updatedState = updatePhase(updatedState, phase, false, undefined, `${checked.validationError}${tried}`, rawResponse?.usage);
        continue;
      }

      const asked = this.humanRequestFrom(rawResponse);
      if (asked) {
        updatedState = this.pauseForHuman(updatedState, phase, asked, rawResponse.usage);
        continue;
      }

      const response = normalizeResponse(rawResponse, phases[i].agentName);

      updatedState = updatePhase(
        updatedState,
        phase,
        response.valid,
        response.output,
        response.error,
        response.usage
      );

      if (response.artifacts) {
        for (const artifact of response.artifacts) {
          updatedState = addArtifact(
            updatedState,
            artifact.type,
            artifact.content
          );
        }
      }

      if (checked.attempts > 1) {
        updatedState = addNote(updatedState, `Phase ${phase} needed ${checked.attempts} attempts: the first reply was rejected and the agent was asked again`);
      }

      if (!response.valid) {
        this.logger.info(`Parallel phase ${phase} failed`);
      } else {
        this.logger.info(`Parallel phase ${phase} completed`);
      }
    }

    const allValid = phases.every(({ phase }) => this.getLatestGateFor(updatedState, phase)?.valid);
    if (!allValid) {
      updatedState = addNote(updatedState, 'One or more parallel phases failed');
    }

    return updatedState;
  }

  /** Runs the workflow. A workflow that ends without completing leaves a handoff file beside its state. */
  async executeWorkflow(
    issueBrief: string,
    issueNumber?: number,
    config?: Record<string, unknown>,
    resumeFrom?: WorkflowState,
    options: { until?: AgentName } = {}
  ): Promise<WorkflowState> {
    let state: WorkflowState;
    try {
      state = await this.runWorkflow(issueBrief, issueNumber, config, resumeFrom, options);
    } finally {
      // The run is over for now, whatever ended it: a run that waits for a person is not working
      this.notice?.end();
      this.notice = null;
    }
    try {
      saveHandoff(state);
    } catch (error) {
      this.logger.warn(`Could not write the handoff file: ${error}`);
    }
    return state;
  }

  private async runWorkflow(
    issueBrief: string,
    issueNumber?: number,
    config?: Record<string, unknown>,
    resumeFrom?: WorkflowState,
    options: { until?: AgentName } = {}
  ): Promise<WorkflowState> {
    if (options.until && !AGENT_NAMES.includes(options.until)) {
      throw new Error(`Unknown agent for --until: ${options.until} (expected one of ${AGENT_NAMES.join(', ')})`);
    }

    // Pre-flight validation
    const validation = this.validateSetup();

    if (!validation.valid) {
      const errorMsg = `Setup validation failed: ${validation.errors.join('; ')}`;
      this.logger.error(errorMsg);

      let state = createWorkflowState(issueBrief, issueNumber, config);
      state.status = 'failed';
      state = addNote(state, errorMsg);
      saveWorkflowState(state);

      throw new Error(errorMsg);
    }

    if (validation.warnings.length > 0) {
      validation.warnings.forEach(warning => {
        this.logger.warn(`Warning: ${warning}`);
        this.logger.warn(warning);
      });
    }

    // New work respects the board's WIP limits; resuming existing work does not count as new
    if (!resumeFrom) {
      await this.enforceWipLimits();
    }

    const waiting = pendingExchange(resumeFrom?.humanRequests);
    if (resumeFrom && waiting) {
      throw new Error(`Workflow ${resumeFrom.id} is waiting for an answer to: ${waiting.request.question} (answer it with: factory answer ${resumeFrom.id} "<answer>")`);
    }

    let state: WorkflowState;
    if (resumeFrom) {
      state = this.prepareResume(resumeFrom);
    } else {
      state = createWorkflowState(issueBrief, issueNumber, config);
      state = addNote(state, `Workflow started with brief: ${issueBrief.substring(0, 100)}...`);
      state = this.attachMission(state);
      if (state.status !== 'failed') state = this.attachCharacter(state);
      if (state.status !== 'failed') state = this.attachLookFeel(state);
      if (state.status !== 'failed') state = this.attachLanguage(state);
      if (state.status !== 'failed') state = this.checkModel(state);
      if (state.status !== 'failed') state = this.attachStack(state);
      if (state.status !== 'failed') state = this.attachUiRules(state);
      if (state.status === 'failed') {
        saveWorkflowState(state);
        return state;
      }
    }
    saveWorkflowState(state);
    this.logger.info(resumeFrom ? 'Workflow resumed' : 'Workflow created', { workflowId: state.id, brief: issueBrief.substring(0, 100) });

    // Create GitHub PR for workflow
    if (this.githubAPI && process.env.GITHUB_OWNER && process.env.GITHUB_REPO) {
      try {
        this.prNumber = await this.githubAPI.createPR({
          owner: process.env.GITHUB_OWNER,
          repo: process.env.GITHUB_REPO,
          title: `Factory Workflow: ${issueBrief.substring(0, 50)}`,
          body: `## Software Factory Workflow\n\n**Brief:** ${issueBrief}\n\n**Workflow ID:** ${state.id}\n\n**Status:** Starting execution\n\n### Phase Progress\n- [ ] Product Manager\n- [ ] Analyzer\n- [ ] Architect\n- [ ] Builders\n- [ ] Testers\n- [ ] E2E Tester\n- [ ] Reviewer\n- [ ] Customer Support`,
          branch: `factory/${state.id}`,
          base: 'main'
        });
        state = addNote(state, `GitHub PR created: #${this.prNumber}`);
      } catch (error) {
        this.logger.error(`Failed to create GitHub PR: ${error}`);
      }
    }

    // Execute stages in order; stages already satisfied (resume) are not run again, but the checks after a stage still apply
    this.notice = this.noticeFor(state.id);
    this.notice?.start({ ...(state.issueNumber !== undefined ? { task: state.issueNumber } : {}), phase: STAGES[0].id });

    for (const stage of STAGES) {
      if (stage.id === 'alignment' && !this.alignmentEnabled(state)) {
        if (!state.notes.some(n => n.includes('Alignment stage skipped'))) state = addNote(state, 'Alignment stage skipped: the architect designs from the requirements and the analysis alone');
        continue;
      }
      if (this.isStageDone(state, stage)) {
        this.logger.info(`Skipping completed stage: ${stage.id}`);
      } else {
        const budget = this.tokenBudget();
        if (budget > 0 && (state.tokensUsed ?? 0) >= budget) {
          state = addNote(state, `Token budget reached before stage ${stage.id}: ${state.tokensUsed}/${budget}. Raise FACTORY_MAX_TOKENS and run: factory retry ${state.id}`);
          state.status = 'paused';
          saveWorkflowState(state);
          this.logger.warn(`Token budget reached (${state.tokensUsed}/${budget}); workflow paused`);
          return state;
        }

        this.notice?.phase({ phase: stage.id });
        this.mail = this.notice?.inbox() ?? null;
        state = stage.mode === 'parallel'
          ? await this.executeParallelPhases(
              state,
              stage.agents.map(agent => ({ phase: agent, agentName: agent, input: this.buildInput(state, agent) }))
            )
          : await this.executeSequentialPhase(
              state,
              stage.agents[0],
              stage.agents[0],
              this.buildInput(state, stage.agents[0])
            );
        // the stage has seen what was said to this run: it is done
        this.mail?.ack();
        this.mail = null;
        state = this.flushContextNotes(state);
        saveWorkflowState(state);

        const question = pendingExchange(state.humanRequests);
        if (question) {
          state = addNote(state, `Paused: waiting for a person to answer. Answer with: factory answer ${state.id} "<answer>"`);
          state.status = 'paused';
          saveWorkflowState(state);
          this.logger.info(`Workflow ${state.id} paused for a person: ${question.request.question}`);
          return state;
        }

        const failed = stage.agents.filter(agent => !this.getLatestGateFor(state, agent)?.valid);
        if (failed.length > 0) {
          return this.failWorkflow(state, stage, failed);
        }

        if (stage.id === 'build') {
          const note = this.planDeviationNote(state);
          if (note) state = addNote(state, note);
        }
      }

      // A person confirms the design concept before the architect starts (when the alignment stage ran and approval is on)
      if (stage.id === 'alignment' && this.conceptApprovalRequired(state) && conceptReview(state.humanRequests) === 'none') {
        state = this.askForConceptApproval(state);
        saveWorkflowState(state);
        return state;
      }

      // What the alignment stage learned is drafted as wiki pages once the concept is through (confirmed, or confirmation is off)
      if (stage.id === 'alignment') state = this.draftWikiPages(state);

      // A person approves the plan before anything is built (when plan approval is on)
      if ((stage.agents as string[]).includes(PLAN_PHASE) && this.planApprovalRequired(state) && planReview(state.humanRequests) === 'none') {
        state = this.askForPlanApproval(state);
        saveWorkflowState(state);
        return state;
      }

      // The plan is through (approved, or approval is off): its files are what this run now says it will change
      if ((stage.agents as string[]).includes(PLAN_PHASE) && this.notice) {
        const plan = parsePlan(this.getLatestArtifactByPhase(state, PLAN_PHASE)?.implementation_plan, this.planOptions(state));
        if (plan.ok) this.notice.claim(planFiles(plan.plan));
      }

      if (options.until && (stage.agents as string[]).includes(options.until)) {
        state = addNote(state, `Stopped after ${options.until} (--until). Continue with: factory retry ${state.id}`);
        state.status = 'paused';
        saveWorkflowState(state);
        this.logger.info(`Stopped after ${options.until}; ${state.tokensUsed ?? 0} tokens used`);
        return state;
      }
    }

    // Workflow completed
    this.logger.info(`Tokens used: ${state.tokensUsed ?? 0}`);
    state.status = 'completed';
    state.currentPhase = 'completed';
    state = addNote(state, 'Workflow completed successfully');
    saveWorkflowState(state);

    // Merge only if the repo policy (read from the base branch) allows it
    state = await this.maybeAutoMerge(state);

    this.logger.info('Workflow execution complete', { workflowId: state.id });
    return state;
  }

  /**
   * Evaluates .factory/policy.json (from origin/main, never from the PR) and merges
   * only when the policy allows auto-merge and every required check passed.
   * Anything unclear leaves the PR open for a human.
   */
  private async maybeAutoMerge(state: WorkflowState): Promise<WorkflowState> {
    if (!this.githubAPI || !this.prNumber) return state;

    let decision: Decision;
    let headSha: string;
    try {
      const info = await this.githubAPI.getPRInfo(this.prNumber);
      headSha = info.headSha;
      decision = evaluatePolicy(this.loadBasePolicy(), info);
    } catch (error) {
      this.logger.warn(`Auto-merge skipped: could not evaluate policy: ${error}`);
      return addNote(state, 'Auto-merge skipped: could not evaluate policy');
    }

    if (!decision.autoMerge) {
      const message = `Needs a human merge (${decision.approvals} approval${decision.approvals === 1 ? '' : 's'}): ${decision.reasons.join('; ')}`;
      this.logger.info(message);
      return this.askPersonAboutMerge(addNote(state, message), {
        question: `Please review and merge this PR (${decision.approvals} approval${decision.approvals === 1 ? '' : 's'}).`,
        why: decision.reasons
      });
    }

    if (decision.require.includes('reviewer_verdict') && this.getLatestGateFor(state, 'reviewer')?.valid !== true) {
      return this.askPersonAboutMerge(addNote(state, 'Auto-merge skipped: reviewer verdict is not valid'), {
        question: 'The reviewer did not approve this change. Send it back for fixes, or merge it anyway?',
        why: ["the reviewer's verdict is not valid"]
      });
    }

    if (decision.require.includes('ci')) {
      const ci = await this.waitForCi(headSha);
      if (ci !== 'success') {
        this.logger.info(`Auto-merge skipped: CI is ${ci}`);
        return this.askPersonAboutMerge(addNote(state, `Auto-merge skipped: CI is ${ci}`), {
          question: ci === 'failure' ? 'CI failed on this PR. Fix it, or merge anyway?' : `CI did not finish green (${ci}). Check the checks, then merge or fix.`,
          why: [`CI is ${ci}`]
        });
      }
    }

    try {
      await this.githubAPI.autoMergePR(this.prNumber);
      return addNote(state, `PR #${this.prNumber} auto-merged (${decision.reasons.join('; ')})`);
    } catch (error) {
      this.logger.warn(`Failed to auto-merge PR: ${error}`);
      return this.askPersonAboutMerge(addNote(state, 'Auto-merge failed; a human needs to merge'), {
        question: 'The merge itself failed. Please merge this PR by hand.',
        why: [`the merge call failed: ${error instanceof Error ? error.message : String(error)}`]
      });
    }
  }

  /**
   * The only way a run asks a person to merge. Agents merge after the review cycle; a person is asked only when the policy
   * demands one or the cycle did not end green. The question is put at the top of a PR comment and the PR gets the
   * needs-human label, so it cannot be missed.
   */
  private async askPersonAboutMerge(state: WorkflowState, ask: { question: string; why: string[] }): Promise<WorkflowState> {
    const api = this.githubAPI;
    if (!api || !this.prNumber) return state;
    const body = [
      '## A person is needed: merge decision',
      '',
      `**${ask.question}**`,
      '',
      'Why the factory did not merge it:',
      ...ask.why.map(w => `- ${w}`),
      '',
      'The review cycle for this run is recorded in the workflow notes. Merge the PR, or comment with what to change.'
    ].join('\n');
    await api.postComment(this.prNumber, body).catch(() => undefined);
    await api.addLabel(this.prNumber, 'needs-human').catch(() => undefined);
    return addNote(state, `Asked a person about the merge: ${ask.question}`);
  }

  private async waitForCi(sha: string): Promise<'success' | 'failure' | 'pending' | 'none'> {
    const pollMs = Number(process.env.FACTORY_CI_POLL_MS) || 30_000;
    const timeoutMs = Number(process.env.FACTORY_CI_TIMEOUT_MS) || 15 * 60_000;
    const deadline = Date.now() + timeoutMs;
    let result: 'success' | 'failure' | 'pending' | 'none' = 'none';

    for (;;) {
      result = await this.githubAPI!.getCheckSummary(sha);
      if (result === 'success' || result === 'failure' || Date.now() >= deadline) return result;
      await this.sleep(pollMs);
    }
  }

  private loadBasePolicy(): Policy {
    return loadPolicy('origin/main');
  }

  /**
   * Refuses to start new work when the board's WIP limits are reached (.factory/board.json).
   * Reading open PRs is best effort: if GitHub cannot be reached the limit is not enforced.
   */
  private async enforceWipLimits(): Promise<void> {
    const board = this.loadWipBoard();
    if (!board || !board.wip_enforcement.block_new_work) return;
    const override = board.wip_enforcement.override_env;
    if (override && process.env[override]) {
      this.logger.warn(`WIP limits ignored (${override} is set)`);
      return;
    }
    if (!this.githubAPI || !process.env.GITHUB_OWNER || !process.env.GITHUB_REPO) return;

    let counts;
    try {
      counts = await this.githubAPI.getWipCounts();
    } catch (error) {
      this.logger.warn(`WIP check skipped: ${error}`);
      return;
    }

    const decision = evaluateWip(board, counts);
    if (!decision.canStart) {
      throw new Error(`WIP limit reached. ${decision.reasons.join('. ')}. Set ${override ?? 'the override'} to start anyway.`);
    }
  }

  private loadWipBoard(): Board | null {
    return loadBoardIfPresent();
  }

  /** Max tokens per workflow (input + output + cache); 0 disables. Tune with FACTORY_MAX_TOKENS. */
  private tokenBudget(): number {
    const fromEnv = Number(process.env.FACTORY_MAX_TOKENS);
    return Number.isFinite(fromEnv) && fromEnv >= 0 && process.env.FACTORY_MAX_TOKENS !== undefined
      ? fromEnv
      : 600_000;
  }

  private getLatestGateFor(state: WorkflowState, phase: Phase) {
    const gates = state.phases.filter(p => p.phase === phase);
    return gates[gates.length - 1] || null;
  }

  private isStageDone(state: WorkflowState, stage: Stage): boolean {
    return stage.agents.every(agent => this.getLatestGateFor(state, agent)?.valid === true);
  }

  /** Keep only validated work; failed gates and their artifacts are re-run. */
  private prepareResume(previous: WorkflowState): WorkflowState {
    // A plan sent back for changes is revised: the architect's work is dropped so it runs again with the answer
    const sentBack = planReview(previous.humanRequests) === 'changes';
    // ... and so is a concept sent back: the alignment agent runs again with the answer
    const conceptSentBack = conceptReview(previous.humanRequests) === 'changes';
    const okPhases = new Set(
      AGENT_NAMES.filter(agent => this.getLatestGateFor(previous, agent)?.valid === true && !(sentBack && agent === PLAN_PHASE) && !(conceptSentBack && agent === CONCEPT_PHASE))
    );
    const dropped = previous.phases.filter(p => !okPhases.has(p.phase as AgentName)).length;

    let state: WorkflowState = {
      ...previous,
      status: 'running',
      updatedAt: new Date().toISOString(),
      humanRequests: conceptSentBack ? consumeConceptChanges(sentBack ? consumePlanChanges(previous.humanRequests) : previous.humanRequests) : (sentBack ? consumePlanChanges(previous.humanRequests) : previous.humanRequests),
      phases: previous.phases.filter(p => okPhases.has(p.phase as AgentName) && p.valid),
      artifacts: previous.artifacts.filter(a => okPhases.has(a.phase as AgentName))
    };
    state = addNote(state, `Resumed: keeping ${okPhases.size} completed phases, re-running ${dropped} failed gates`);
    return state;
  }

  private async failWorkflow(state: WorkflowState, stage: Stage, failedAgents: AgentName[]): Promise<WorkflowState> {
    state = addNote(state, `Workflow stopped at ${stage.id} stage: ${failedAgents.join(', ')}`);
    state.status = 'failed';
    saveWorkflowState(state);

    if (this.githubAPI && this.prNumber) {
      const details = failedAgents
        .map(agent => `- **${agent}**: ${this.getLatestGateFor(state, agent)?.error || 'Unknown error'}`)
        .join('\n');
      try {
        await this.githubAPI.postComment(
          this.prNumber,
          `❌ Workflow failed at stage: **${stage.id}**\n\n${details}`
        );
      } catch (error) {
        this.logger.error(`Failed to post failure comment: ${error}`);
      }
    }

    return state;
  }

  /** Input handed to each agent; payloads come from earlier phases' artifacts. */
  /** The input for an agent, plus any decisions a person already made for its phase. */
  private buildInput(state: WorkflowState, agent: AgentName): Record<string, unknown> {
    const base = this.buildBaseInput(state, agent);
    const humanAnswers = answersFor(state.humanRequests, agent);
    // ... and what other runs said to this one, as untrusted text: every agent of the stage is handed it
    const messages = this.mail && this.mail.messages.length ? { messages: this.mail.messages.map(messageForAgent) } : {};
    const { kept, dropped } = restrictToInputs(agent, { ...(humanAnswers.length > 0 ? { ...base, humanAnswers } : base), ...messages });
    if (dropped.length) this.logger.warn(`Input for ${agent} held ${dropped.join(', ')}, which its contract does not list: not handed over`);
    const input = kept;
    // The context pack: fixed key order, and shortened only when over the agent's cap (prompt-budgets.json)
    const { context, meta } = packContext(input, contextBudget(agent));
    const note = describePack(agent, meta);
    if (note) {
      this.logger.warn(note);
      this.contextNotes.push(note);
    }
    return context;
  }

  private buildBaseInput(state: WorkflowState, agent: AgentName): Record<string, unknown> {
    const pm = this.getLatestArtifactByPhase(state, 'product-manager');
    const analyzer = this.getLatestArtifactByPhase(state, 'analyzer');
    const architect = this.getLatestArtifactByPhase(state, 'software-architect');
    const builders: AgentName[] = ['backend-engineer', 'frontend-engineer', 'infrastructure-engineer'];
    // Agents that plan or judge direction see the mission; builders work from the plan that already carries it
    const mission = state.mission ? { mission: missionForAgents(state.mission) } : {};
    // The interface is built, worded and judged against the declared look and feel
    const lookfeel = state.lookfeel ? { lookfeel: lookFeelForAgents(state.lookfeel) } : {};
    // ... and to the declared character, which shapes what the product does and says at moments like failure and refusal
    const character = state.character ? { character: characterForAgents(state.character) } : {};
    // ... and every agent that names things uses the project's shared vocabulary
    const language = state.language ? { language: languageForAgents(state.language) } : {};
    // ... and the agents that choose or build with a framework are told which one the project uses
    const stack = state.stack ? { stack: stackForAgents(state.stack) } : {};
    // ... and whoever builds or judges an interface is handed the standing rules for it
    const uiRules = state.uiRules ? { ui_rules: uiRulesForAgents(state.uiRules) } : {};
    // ... and whoever designs, builds, tests or judges the domain is handed the project's model of it
    const domain = state.model ? { domain_model: modelForAgents(state.model) } : {};

    const concept = this.getLatestArtifactByPhase(state, CONCEPT_PHASE)?.design_concept;
    const designConcept = concept ? { designConcept: concept } : {};

    // ... and the architect is told what the other runs are doing, so it does not plan into their files
    const others = agent === 'software-architect' ? this.notice?.others() ?? [] : [];
    const noticeBoard = others.length ? { noticeBoard: others } : {};

    switch (agent) {
      case 'alignment':
        return { brief: state.issueBrief, productManagerOutput: pm, analyzerOutput: analyzer, ...mission, ...language, ...domain };
      case 'product-manager':
        return { brief: state.issueBrief, ...mission, ...language, ...domain };
      case 'analyzer':
        return { brief: state.issueBrief, productManagerOutput: pm, ...stack, ...mission, ...language };
      case 'software-architect':
        return { brief: state.issueBrief, productManagerOutput: pm, analyzerOutput: analyzer, ...designConcept, ...noticeBoard, ...stack, ...mission, ...language, ...domain };
      case 'backend-engineer':
        return { architectOutput: architect, analyzerOutput: analyzer, productManagerOutput: pm, ...stack, ...language, ...domain };
      case 'infrastructure-engineer':
        return { architectOutput: architect, analyzerOutput: analyzer, productManagerOutput: pm, ...stack };
      case 'frontend-engineer':
        return { architectOutput: architect, analyzerOutput: analyzer, productManagerOutput: pm, ...stack, ...uiRules, ...character, ...lookfeel, ...language, ...domain };
      case 'automation-tester':
        return {
          builderOutputs: this.getAllArtifactsByPhases(state, builders),
          architectOutput: architect,
          productManagerOutput: pm,
          ...stack,
          ...domain
        };
      case 'e2e-tester':
        return {
          builderOutputs: this.getAllArtifactsByPhases(state, builders),
          testerOutput: this.getLatestArtifactByPhase(state, 'automation-tester'),
          productManagerOutput: pm,
          ...stack,
          ...uiRules,
          ...domain
        };
      case 'reviewer':
        return { allArtifacts: compactArtifacts(state.artifacts), planCheck: this.planCheck(state), ...(state.model ? { modelCheck: this.modelCheck(state) } : {}), ...this.languageCheck(state), ...uiRules, ...domain, ...mission, ...character, ...lookfeel, ...language };
      case 'customer-support':
        return { allArtifacts: compactArtifacts(state.artifacts), brief: state.issueBrief, ...character, ...lookfeel, ...language };
    }
  }

  private getLatestArtifact(state: WorkflowState) {
    return state.artifacts[state.artifacts.length - 1]?.content || null;
  }

  private getLatestArtifactByPhase(state: WorkflowState, phase: Phase) {
    const artifacts = state.artifacts.filter(a => a.phase === phase);
    return artifacts[artifacts.length - 1]?.content || null;
  }

  private getAllArtifactsByPhases(state: WorkflowState, phases: Phase[]) {
    return state.artifacts
      .filter(a => phases.includes(a.phase))
      .reduce((acc, a) => ({ ...acc, [a.phase]: a.content }), {});
  }
}

export async function mockAgentInvoker(
  state: WorkflowState,
  agentName: string,
  input: Record<string, unknown>
): Promise<AgentResponse> {
  await new Promise(resolve => setTimeout(resolve, 100));

  // Contract-conformant stub: every required payload key is present
  const payload = stubPayload(agentName, Object.keys(input));

  return {
    phase: agentName as Phase,
    valid: true,
    output: {
      agent: agentName,
      processedInputKeys: Object.keys(input)
    },
    artifacts: [
      {
        type: `${agentName}-output`,
        content: {
          agent: agentName,
          timestamp: new Date().toISOString(),
          inputKeys: Object.keys(input),
          ...payload
        }
      }
    ],
    ...payload
  } as AgentResponse;
}
