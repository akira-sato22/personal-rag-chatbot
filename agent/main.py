import os

from bedrock_agentcore.runtime import BedrockAgentCoreApp
from strands.tools.mcp import MCPClient

from rag_agent.config import build_model, gateway_transport, load_settings
from rag_agent.session import ChatSession

app = BedrockAgentCoreApp()
_session: ChatSession | None = None


def get_session() -> ChatSession:
    # AgentCore は 1 セッションに 1 つの microVM を割り当てるので、
    # プロセスに 1 つの会話を持てばよい。
    global _session
    if _session is None:
        settings = load_settings(os.environ)
        _session = ChatSession(
            build_model(settings),
            lambda: [MCPClient(gateway_transport(settings))],
        )
    return _session


@app.entrypoint
async def invoke(payload):
    async for event in get_session().handle(payload):
        yield event


if __name__ == "__main__":
    app.run()
