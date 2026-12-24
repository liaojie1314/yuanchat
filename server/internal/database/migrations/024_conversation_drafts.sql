-- +goose Up
ALTER TABLE conversation_members
    ADD COLUMN draft_text TEXT NOT NULL DEFAULT '',
    ADD COLUMN draft_revision BIGINT NOT NULL DEFAULT 0
        CHECK (draft_revision BETWEEN 0 AND 9007199254740991),
    ADD COLUMN draft_mutation_id UUID;

-- +goose Down
ALTER TABLE conversation_members
    DROP COLUMN draft_mutation_id,
    DROP COLUMN draft_revision,
    DROP COLUMN draft_text;
