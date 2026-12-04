import { disableTool } from 'eve/tools';

// Edits and the raw shell are off for the orchestrator, as on every driver: shell goes through shephrd's run_command.
export default disableTool();
