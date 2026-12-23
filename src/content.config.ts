import { file, glob } from "astro/loaders";
import { defineCollection, z } from "astro:content";

const blog = defineCollection({
  loader: glob({ base: "./src/content/blog", pattern: "**/*.{md,mdx}" }),
  schema: ({ image }) =>
    z.object({
      title: z.string(),
      description: z.string(),
      pubDate: z.coerce.date(),
      updatedDate: z.coerce.date().optional(),
      imgDesc: z.string().optional(),
      heroImage: image().optional(),
    }),
});

const khana = defineCollection({
  loader: glob({ base: "./src/content/khana", pattern: "**/*.{md,mdx}" }),
  schema: ({ image }) =>
    z.object({
      title: z.string(),
      description: z.string(),
      pubDate: z.coerce.date(),
      updatedDate: z.coerce.date().optional(),
      imgDesc: z.string().optional(),
      heroImage: image().optional(),
      location: z.string(),
      cuisine: z.string().optional(),
      dateOfVisit: z.coerce.date(),
      billAmount: z.number().nonnegative().optional(),
      peopleCount: z.number().int().positive().optional(),
      rating: z.number().min(0).max(5),
      pinned: z.boolean().optional().default(false),
      gallery: z
        .array(
          z.object({
            src: image(),
            alt: z.string().optional(),
            caption: z.string().optional(),
          })
        )
        .optional(),
    }),
});

const watches = defineCollection({
  loader: glob({
    base: "./src/content/watches",
    pattern: ["**/*.{md,mdx}", "!**/README.md"],
  }),
  schema: z.object({
    title: z.string(),
    // movie | manga | anime | light novel | book | articles | other (free string allows custom types)
    mediaType: z.string(),
    genre: z.array(z.string()).optional().default([]),
    rating: z.number().min(0).max(5).optional(),
    progress: z.enum(["consuming", "want", "finished", "dropped"]),
    notes: z.string().optional(),
    startDate: z.coerce.date().optional(),
    finishedDate: z.coerce.date().optional(),
    date: z.coerce.date().optional(),
  }),
});

// One YAML file, keyed by a short id per goal. Done-ness is the presence of a
// `done` date, so "when" is never lost. Sub-items are one level deep.
const bucketStep = z.object({
  title: z.string(),
  short: z.string().optional(),
  done: z.coerce.date().optional(),
  notes: z.string().optional(),
});

const bucketlist = defineCollection({
  loader: file("src/content/bucketlist.yaml"),
  schema: z.object({
    title: z.string(),
    category: z.string().optional(),
    compact: z.boolean().optional(),
    done: z.coerce.date().optional(),
    notes: z.string().optional(),
    items: z.array(bucketStep).optional().default([]),
  }),
});

export const collections = { blog, khana, watches, bucketlist };
