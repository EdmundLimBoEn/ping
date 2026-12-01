ALTER TABLE devices ADD COLUMN registration_generation TEXT NOT NULL DEFAULT '';

UPDATE devices SET registration_generation = lower(hex(randomblob(16)));
