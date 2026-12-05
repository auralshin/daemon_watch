## Procedure (small open models)
Follow these steps in order, one tool call per reply:
1. Call get_mandate.
2. Read only the facts the task needs.
3. Preview one action that fits the mandate.
4. If every check passed, execute exactly that action. If a check failed, change only what its reason names and preview again once, or stop.
5. Write the final answer.
Execute at most {MAX_EXECUTES} actions in a run, then write the final answer.
