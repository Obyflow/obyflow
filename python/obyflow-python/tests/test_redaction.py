from obyflow.redaction import RedactionConfig, redact_attributes


def test_author_metadata_is_kept_while_authorization_is_redacted():
    result = redact_attributes(
        {
            "author": "Jane",
            "authorization": "opaque-value",
            "nested": {"author": "Jane", "authorization": "opaque-value"},
        }
    )
    assert result == {
        "author": "Jane",
        "authorization": "[REDACTED]",
        "nested": {"author": "Jane", "authorization": "[REDACTED]"},
    }


def test_author_is_kept_regardless_of_casing():
    result = redact_attributes({"Author": "Jane", "AUTHOR": "Jane"})
    assert result == {"Author": "Jane", "AUTHOR": "Jane"}


def test_explicit_author_field_in_custom_config_is_still_redacted():
    result = redact_attributes({"author": "Jane"}, RedactionConfig(fields=["author"]))
    assert result == {"author": "[REDACTED]"}
