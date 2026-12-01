import pytest

from rag_agent.config import (
    MAX_TOKENS,
    ConfigError,
    build_model,
    gateway_transport,
    load_settings,
)

ENV = {
    "MODEL_ID": "jp.anthropic.claude-haiku-5-5",
    "BEDROCK_REGION": "ap-northeast-1",
    "GATEWAY_URL": "https://gw.example/mcp",
}


def test_settings_are_read_from_environment():
    settings = load_settings(ENV)

    assert settings.model_id == "jp.anthropic.claude-haiku-5-5"
    assert settings.region == "ap-northeast-1"
    assert settings.gateway_url == "https://gw.example/mcp"


def test_region_falls_back_to_aws_region():
    env = {k: v for k, v in ENV.items() if k != "BEDROCK_REGION"} | {"AWS_REGION": "us-east-1"}

    assert load_settings(env).region == "us-east-1"


@pytest.mark.parametrize("missing", ["MODEL_ID", "GATEWAY_URL"])
def test_missing_required_setting_is_an_error(missing):
    env = {k: v for k, v in ENV.items() if k != missing}

    with pytest.raises(ConfigError, match=missing):
        load_settings(env)


def test_model_has_thinking_disabled_and_fixed_max_tokens():
    config = build_model(load_settings(ENV)).get_config()

    assert config["model_id"] == "jp.anthropic.claude-haiku-5-5"
    assert config["max_tokens"] == MAX_TOKENS == 2048
    assert config["additional_request_fields"] == {"thinking": {"type": "disabled"}}
    assert "temperature" not in config


def test_gateway_transport_signs_for_agentcore_in_settings_region():
    captured = {}

    def fake_factory(**kwargs):
        captured.update(kwargs)
        return "transport"

    transport = gateway_transport(load_settings(ENV), factory=fake_factory)

    assert transport() == "transport"
    assert captured == {
        "endpoint": "https://gw.example/mcp",
        "aws_service": "bedrock-agentcore",
        "aws_region": "ap-northeast-1",
    }
