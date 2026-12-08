import { z } from "zod";

export const LANGUAGE_CODE_PATTERN = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$|^auto$/;
export const MAX_EXTRACT_TEXT_LENGTH = 100_000;

export const extractUrlBodySchema = z
  .object({
    url: z.string().trim().min(1, '"url" must not be empty.'),
    language: z
      .string()
      .trim()
      .regex(LANGUAGE_CODE_PATTERN, "Invalid language code.")
      .optional(),
    skipCache: z.boolean().optional(),
  })
  .strict();

export type ExtractUrlBody = z.infer<typeof extractUrlBodySchema>;

export const extractTextBodySchema = z
  .object({
    text: z
      .string()
      .trim()
      .min(1, '"text" must not be empty.')
      .max(MAX_EXTRACT_TEXT_LENGTH, '"text" must not exceed 100,000 characters.'),
  })
  .strict();

export type ExtractTextBody = z.infer<typeof extractTextBodySchema>;
