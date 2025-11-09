import { GoogleGenAI, Type } from "@google/genai";
import { StatementData } from "../types";

// This declaration is necessary because we are loading PDF.js from a CDN.
declare const pdfjsLib: any;

const API_KEY = import.meta.env.VITE_API_KEY;

if (!API_KEY) {
  throw new Error("API_KEY environment variable not set.");
}

const ai = new GoogleGenAI({ apiKey: API_KEY });

// Custom Error Classes
class PDFProcessingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PDFProcessingError";
  }
}

class AIProcessingError extends Error {
  constructor(message: string, public originalError?: unknown) {
    super(message);
    this.name = "AIProcessingError";
  }
}

// Convert PDF to images with memory cleanup
async function convertPdfToImages(
  file: File,
  onProgress?: (current: number, total: number) => void
): Promise<string[]> {
  const images: string[] = [];
  const fileReader = new FileReader();

  return new Promise((resolve, reject) => {
    fileReader.onload = async (event) => {
      if (!event.target?.result) {
        return reject(new PDFProcessingError("Failed to read file."));
      }

      let pdf;
      try {
        const typedarray = new Uint8Array(event.target.result as ArrayBuffer);
        pdf = await pdfjsLib.getDocument(typedarray).promise;
        const totalPages = pdf.numPages;

        // Adjust scale based on number of pages for performance
        const scale = totalPages > 5 ? 1.2 : 1.5;

        for (let i = 1; i <= totalPages; i++) {
          const page = await pdf.getPage(i);
          const viewport = page.getViewport({ scale });
          const canvas = document.createElement("canvas");
          const context = canvas.getContext("2d");
          canvas.height = viewport.height;
          canvas.width = viewport.width;

          if (context) {
            await page.render({ canvasContext: context, viewport }).promise;
            // Use JPEG compression quality of 0.9 for better file size
            images.push(canvas.toDataURL("image/jpeg", 0.9).split(",")[1]);
          }

          // Cleanup page resources
          page.cleanup();

          // Report progress
          if (onProgress) {
            onProgress(i, totalPages);
          }
        }

        resolve(images);
      } catch (error) {
        reject(
          new PDFProcessingError(
            `Failed to process PDF file: ${error instanceof Error ? error.message : "Unknown error"}`
          )
        );
      } finally {
        // Cleanup PDF document resources
        if (pdf) {
          pdf.cleanup();
          pdf.destroy();
        }
      }
    };

    fileReader.onerror = () =>
      reject(new PDFProcessingError("Error reading file."));
    fileReader.readAsArrayBuffer(file);
  });
}

// Enhanced schema with better constraints
const statementSchema = {
  type: Type.OBJECT,
  properties: {
    cardType: {
      type: Type.STRING,
      description:
        "The exact card type/variant (e.g., 'HDFC Regalia First', 'SBI SimplyCLICK', 'ICICI Amazon Pay')",
    },
    cardHolderName: {
      type: Type.STRING,
      description: "Full name of cardholder as printed on statement",
    },
    cardLastFourDigits: {
      type: Type.STRING,
      description: "Last 4 digits of card number (exactly 4 digits)",
    },
    billingCycle: {
      type: Type.STRING,
      description:
        "Billing cycle period (e.g., '02 Oct 2025 – 02 Nov 2025')",
    },
    paymentDueDate: {
      type: Type.STRING,
      description:
        "Payment due date in format 'DD MMM YYYY' (e.g., '12 Nov 2025')",
    },
    totalDues: {
      type: Type.NUMBER,
      description:
        "Total amount due (numeric value without currency symbol)",
      minimum: 0,
    },
    transactions: {
      type: Type.ARRAY,
      description: "Complete list of all transactions from the statement",
      items: {
        type: Type.OBJECT,
        properties: {
          date: {
            type: Type.STRING,
            description: "Transaction date in DD/MM/YYYY format",
          },
          description: {
            type: Type.STRING,
            description: "Transaction merchant/description exactly as shown",
          },
          amount: {
            type: Type.NUMBER,
            description:
              "Transaction amount (positive for debits, negative for credits)",
          },
        },
        required: ["date", "description", "amount"],
      },
    },
  },
  required: [
    "cardType",
    "cardHolderName",
    "cardLastFourDigits",
    "billingCycle",
    "paymentDueDate",
    "totalDues",
    "transactions",
  ],
};

// Validation function
function validateStatementData(data: any): asserts data is StatementData {
  const requiredFields = [
    "cardType",
    "cardHolderName",
    "cardLastFourDigits",
    "billingCycle",
    "paymentDueDate",
    "totalDues",
    "transactions",
  ];

  for (const field of requiredFields) {
    if (!(field in data)) {
      throw new AIProcessingError(`Missing required field: ${field}`);
    }
  }

  if (!Array.isArray(data.transactions)) {
    throw new AIProcessingError("Transactions must be an array");
  }

  // Validate card last four digits format
  if (!/^\d{4}$/.test(data.cardLastFourDigits)) {
    throw new AIProcessingError(
      "Card last four digits must be exactly 4 numeric digits"
    );
  }

  // Validate total dues is a number
  if (typeof data.totalDues !== "number" || data.totalDues < 0) {
    throw new AIProcessingError("Total dues must be a positive number");
  }
}

// Main parsing function with retry logic
async function parseStatementWithRetry(
  imageParts: any[],
  maxRetries: number = 2
): Promise<StatementData> {
  const prompt = `You are an expert financial assistant specialized in parsing credit card statements. 
Analyze the provided credit card statement images and extract ALL information accurately.

CRITICAL INSTRUCTIONS:
- Extract the exact card type/variant as shown (e.g., 'HDFC Regalia', 'SBI SimplyCLICK', 'ICICI Amazon Pay')
- Extract cardholder's full name exactly as shown on the statement
- Extract last 4 digits of card number (must be exactly 4 digits)
- Extract billing cycle dates in the exact format shown on statement
- Extract payment due date
- Extract total amount due (numeric value only, no currency symbols)
- Extract ALL transactions with:
  * Exact transaction dates (DD/MM/YYYY format)
  * Complete merchant/transaction descriptions
  * Exact amounts (positive for debits/charges, negative for credits/refunds)
- Do not skip any transactions
- Ensure all amounts are in proper numeric format

Return the data in valid JSON format matching the provided schema.`;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: "gemini-2.0-flash-exp",
        contents: { parts: [{ text: prompt }, ...imageParts] },
        config: {
          responseMimeType: "application/json",
          responseSchema: statementSchema,
          temperature: 0.1, // Lower temperature for consistent extraction
        },
      });

      const parsedText = response.text?.trim();

      if (!parsedText) {
        throw new AIProcessingError("Received empty response from AI model");
      }

      const parsedData = JSON.parse(parsedText);
      validateStatementData(parsedData);

      return parsedData;
    } catch (error) {
      if (attempt === maxRetries) {
        if (error instanceof SyntaxError) {
          throw new AIProcessingError(
            "Failed to parse AI response as JSON",
            error
          );
        }
        if (
          error instanceof AIProcessingError ||
          error instanceof PDFProcessingError
        ) {
          throw error;
        }
        console.error("AI API Error:", error);
        throw new AIProcessingError(
          "Failed to process statement with AI model. Please ensure the document is a valid credit card statement.",
          error
        );
      }
      // Wait before retrying (exponential backoff)
      await new Promise((resolve) =>
        setTimeout(resolve, 1000 * Math.pow(2, attempt))
      );
    }
  }

  throw new AIProcessingError("Failed after maximum retries");
}

// Main export function
export async function parseStatementPdf(
  file: File,
  onProgress?: (current: number, total: number) => void
): Promise<StatementData> {
  // Validate file type
  if (file.type !== "application/pdf") {
    throw new PDFProcessingError("File must be a PDF document");
  }

  // Validate file size (max 20MB for API inline data limits)
  const maxSize = 20 * 1024 * 1024; // 20MB
  if (file.size > maxSize) {
    throw new PDFProcessingError(
      "PDF file size exceeds 20MB limit. Please use a smaller file."
    );
  }

  // Convert PDF to images
  let imageB64s: string[];
  try {
    imageB64s = await convertPdfToImages(file, onProgress);
  } catch (error) {
    if (error instanceof PDFProcessingError) {
      throw error;
    }
    throw new PDFProcessingError(
      `Failed to convert PDF: ${error instanceof Error ? error.message : "Unknown error"}`
    );
  }

  if (imageB64s.length === 0) {
    throw new PDFProcessingError(
      "Could not extract any pages from the PDF. The file may be corrupted."
    );
  }

  // Prepare image parts for API
  const imageParts = imageB64s.map((img) => ({
    inlineData: {
      data: img,
      mimeType: "image/jpeg",
    },
  }));

  // Parse with AI and retry logic
  try {
    return await parseStatementWithRetry(imageParts);
  } catch (error) {
    if (
      error instanceof AIProcessingError ||
      error instanceof PDFProcessingError
    ) {
      throw error;
    }
    throw new AIProcessingError(
      "An unexpected error occurred while processing the statement",
      error
    );
  }
}

// Optional: Export error classes for external error handling
export { PDFProcessingError, AIProcessingError };
