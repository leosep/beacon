# AI assistant

The assistant runs language models on your own hardware with Ollama. Questions never leave the device, unless you connect it to another server.

**Answers can be wrong**, even when they sound certain. Check anything important, above all medical, electrical and chemical questions, in the sources it lists.

## Set it up

1. Install the **AI Assistant** app from the Apps page.
2. Open AI Assistant, then Models, and pull one. `llama3.2:1b` suits a Pi 4 with 4 GB.
3. Pull the embedding model too. It lets Beacon find passages by meaning instead of exact words.

A Raspberry Pi writes a few words per second.

### Devices with 1 GB of memory

Install the **Small AI Assistant** instead. It downloads and selects a very small model by itself, about 320 MB in total, so you can start asking as soon as the download on the Jobs page is finished. It answers simple questions, understands English best, and is wrong often: it can even mix up numbers from a correct source. Each of its answers carries a warning, and the sources below it show the original text. Do not use it for medical or safety decisions.

For better answers, connect Beacon to a stronger computer on your network, see [Use a faster computer](#use-a-faster-computer).

## Your documents

Upload text, Markdown, CSV, HTML, JSON or PDF files. Beacon splits them into passages and gives the matching ones to the model, which then lists its sources.

- Put documents in **collections** and choose one for a conversation.
- Turn off **Use this document in answers** to keep a file without using it.
- Scanned PDFs have no text. Run them through OCR first, for example in Stirling PDF.

**Search the library** adds matching articles from your ZIM files.

## When no model is available

The assistant shows the closest passages from your documents and library, and says that no model was used.

## Images

Up to three pictures can be added to a question. This needs a model that understands images. Pictures are made smaller in the browser and are not stored.

## Settings

Under Settings, AI assistant, you can set the default model, the style, your own instructions, the memory for each conversation, and whether models may think before they answer.

## Use a faster computer

Under **Another AI server** you can enter the address of an Ollama server or an OpenAI-compatible one, such as LM Studio, llama.cpp or vLLM. Questions, pictures and document passages are then sent there. Most of these servers use no encryption and no password, so use them only on a network you trust.

On computers with an NVIDIA card and the NVIDIA Container Toolkit, Beacon uses the card automatically. Other cards are not supported.
