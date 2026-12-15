# QB Nexus Claude setup

Claude (Anthropic) is an optional reasoning provider for QB Nexus chat and voice. It uses the same verified database tools as OpenAI and Gemini. Claude does not change data directly. Actions it proposes still go through the existing confirmation step.

## Configuration

1. In QB Suite Admin → Settings → Integrations, configure **Claude AI** with the Anthropic API key. The key is encrypted and masked by the existing integration settings service. You can also set `ANTHROPIC_API_KEY` in the backend environment.
2. Optional: set the model and token limit in the same entry. The defaults are `claude-sonnet-5-5` and `1024` tokens. The environment fallbacks are `ANTHROPIC_MODEL` and `ANTHROPIC_MAX_TOKENS`.
3. In QB Nexus settings, choose **Anthropic Claude** as the primary or fallback provider.
   - The primary defaults to OpenAI.
   - The fallback defaults to Gemini when OpenAI is primary, and to OpenAI otherwise.
   - Choose **Disabled** to turn off the fallback.

## Voice

The provider choice is sent when a voice session starts and is used for every spoken turn, so Claude answers voice requests too. ElevenLabs handles speech recognition and speech output only. See [qb-nexus-elevenlabs-voice.md](qb-nexus-elevenlabs-voice.md).

## Behavior

- If Claude is not configured, fails, or times out, QB Nexus tries the fallback provider, then the deterministic engine.
- Failed Claude requests log the HTTP status only, never the response body or the key.
- Claude requests send the last six conversation turns with `tool_choice: auto`.
- Never copy the API key into the repo or docs.
