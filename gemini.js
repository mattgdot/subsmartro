import 'dotenv/config';
import { GoogleGenAI } from '@google/genai';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, apiVersion: 'v1beta' });

export async function chooseBestSubtitle(filename, subs) {
    const result = await ai.decisions.create({
        model: 'gemini-decision-2',
        input: `A list of movie subtitles and a given movie filename. Movie filename: ${filename}`,
        questions: {
            best: {
                type: 'choice',
                instructions: 'Which subtitle is most likely to match the movie file?',
                criteria: Object.fromEntries(subs.map((item) => [item.id, item.label])),
            },
        },
    });

    const { best } = result.answers;

    return subs
        .map((sub) => ({ sub, probability: best.probabilities[sub.id] ?? 0 }))
        .sort((a, b) => b.probability - a.probability)  
}
