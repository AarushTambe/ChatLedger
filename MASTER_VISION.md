# MASTER VISION — FRAMER & CHATLEDGER

**Document type:** Permanent product vision and engineering direction\
**Status:** Authoritative\
**Purpose:** Guide all architectural and implementation decisions toward the long-term system.

---

## 1. The Ultimate Goal

Build a personal AI-powered software development system that enables its owner to design, build, test, ship and demonstrate software significantly faster.

The system consists of two closely integrated components:

- **Framer:** The AI software development environment, orchestrator and execution platform.
- **ChatLedger:** The persistent project intelligence, state management and context retrieval layer.

The owner interacts primarily with Framer through natural language.

Framer understands the requested outcome, retrieves project context from ChatLedger, plans the work, coordinates AI agents, manages resources, integrates their contributions and verifies the result.

ChatLedger ensures that project knowledge survives across conversations, development sessions and agent executions.

This is initially a personal engineering system. General commercial applicability is a possible future direction, not an immediate requirement.

## 2. Framer — The Development Environment

Framer should ultimately provide:

1. Natural-language project interaction.
2. Project understanding and architecture retrieval.
3. Task decomposition into independently executable subtasks.
4. Dependency-aware scheduling.
5. Parallel AI agent execution.
6. Agent-specific context and permissions.
7. Controlled access to project files and development tools.
8. Shared resource and token-budget management.
9. Code integration and conflict resolution.
10. Automated testing and verification.
11. Failure detection, retries and recovery.
12. Persistent progress reporting through ChatLedger.
13. A clear interface for observing and controlling development.

Framer should behave like an engineering team coordinated by a technical lead, not a collection of unrelated code-generation agents.

## 3. ChatLedger — Persistent Project Intelligence

ChatLedger is the authoritative project-state and context-retrieval layer.

It must support:

- Projects and their hierarchical structure.
- Folders, subsystems, files, specifications and artifacts.
- Tasks and subtasks.
- Task dependencies and execution relationships.
- Architectural decisions and their history.
- Conversations and their relationship to project work.
- Implementation status and activity history.
- Agent assignments and execution evidence when introduced.
- Test results and verification artifacts.
- Cross-references between related project entities.

A hierarchy provides navigation. A graph provides relationships across the hierarchy.

These must remain distinct concepts.

A file is not a task. A task can affect multiple files. A decision can affect multiple subsystems. A conversation can inform multiple project objects.

Project state is authoritative. Conversations provide context and provenance but must not become the only record of project truth.

## 4. Multi-Agent Development

Framer should eventually support an orchestrated team of specialized agents.

A typical execution flow:

1. Receive a development request.
2. Retrieve the current project state.
3. Understand architecture and constraints.
4. Produce a structured execution plan.
5. Decompose work into subtasks.
6. Identify dependencies and parallelizable work.
7. Assign agents appropriate responsibilities.
8. Give each agent bounded context and tool permissions.
9. Execute independent work concurrently.
10. Coordinate dependent tasks.
11. Integrate contributions.
12. Run tests and review the complete result.
13. Persist actual implementation and verification outcomes.

Agents must not operate with contradictory project assumptions.

Shared files must be protected against uncontrolled concurrent modifications. Use appropriate isolation, integration and conflict-resolution mechanisms.

Agent execution state must be distinguished from durable project state.

## 5. Resource Management

Framer should ultimately have a project-level resource manager.

It must:

- Track model and provider usage.
- Allocate budgets to tasks and agents.
- Reserve resources for integration and verification.
- Track retries and failed executions.
- Support configurable limits.
- Prevent uncontrolled resource consumption.
- Report estimated and actual usage.

Any token allowance or provider entitlement must be verified against actual provider access and terms. Never design around an assumed permanent free allowance.

The architecture should support multiple model providers where practical, without prematurely introducing unnecessary abstraction.

## 6. Engineering Reliability

The system must prioritize correctness over the number of agents or the amount of code generated.

Required principles:

- Retrieve before implementing.
- Plan before substantial changes.
- Preserve existing functionality.
- Use incremental database migrations.
- Never reset a working database to simplify development.
- Use parameterized SQL.
- Enforce project and user ownership.
- Validate relationships and prevent hierarchy cycles.
- Use transactions for related mutations.
- Protect against stale updates.
- Preserve activity history and provenance.
- Test actual behavior.
- Record failures and unresolved issues.
- Never report unverified implementation as complete.

## 7. Architectural Boundaries

Maintain clear responsibilities:

**Framer**

- User interaction.
- Planning and orchestration.
- Agent scheduling.
- Resource allocation.
- Execution coordination.
- Integration and verification workflows.

**ChatLedger**

- Persistent project state.
- Context retrieval.
- Project hierarchy and graph relationships.
- Decisions and history.
- Task and dependency records.
- Implementation evidence.

**Agent Runtime**

- Model execution.
- Tool invocation.
- Scoped file access.
- Agent lifecycle and execution results.

**Development Environment**

- Repository access.
- Source control.
- Build and test execution.
- Local runtime and deployment.

Do not duplicate suitable existing Framer retrieval infrastructure inside ChatLedger. Reuse existing capabilities through stable interfaces where appropriate.

## 8. Personal Engineering Workflow

The system must be useful to its owner before being generalized for other users.

Optimize for:

- Rapid development.
- Reliable project continuity.
- Low context-reconstruction overhead.
- Clear architectural reasoning.
- Safe parallel execution.
- Fast debugging and recovery.
- Repeatable project setup.
- Real software delivery.

An eventual interview/demo mode should allow the owner to demonstrate:

- Requirement analysis.
- Architecture design.
- Task decomposition.
- Agent coordination.
- Live implementation.
- Testing and verification.
- Engineering trade-offs.

The owner must remain capable of understanding and defending the resulting implementation.

## 9. Future Framer Integration

ChatLedger must be designed as a reusable project-intelligence component.

Its interfaces should allow Framer to retrieve and update project state without coupling the data model to a particular model provider or agent runtime.

Preserve stable contracts and explicit ownership boundaries.

Do not prematurely build distributed infrastructure or microservices.

## 10. Mandatory Development Governance

Every substantial implementation follows:

**Understand → Retrieve → Plan → Approve → Implement → Verify → Review → Persist → Resume**

The Architect is responsible for protecting this vision and reviewing implementation direction.

The Developer is responsible for executing approved work and providing evidence.

The user retains authority over consequential product and architectural decisions.

Do not expand scope without justification.

Do not implement speculative features simply because they might be useful in the distant future.

Do not confuse code generation with completed functionality.

## 11. Definition of Success

Framer and ChatLedger are successful when the owner can:

1. Start a project and establish its architecture.
2. Describe a desired outcome instead of manually coordinating every coding step.
3. Have Framer understand existing project state.
4. Have Framer create a dependency-aware execution plan.
5. Have multiple agents execute suitable work concurrently.
6. Integrate and verify their contributions reliably.
7. Resume development without reconstructing project history.
8. Ship working software consistently.
9. Demonstrate the entire engineering workflow to another person.

**Final principle: Build a reliable engineering system, not merely an impressive agent demonstration.**
