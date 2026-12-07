const up = async (tx) => {
  await tx`
    ALTER TABLE user_models
    ADD COLUMN format VARCHAR(32) NOT NULL DEFAULT 'cpm'
  `;
};

const down = async (tx) => {
  await tx`ALTER TABLE user_models DROP COLUMN format`;
};

export { up, down };
