# Amazon Ergo

T3 Code runs Amazon's Ergo coding model on Amazon Bedrock, billed to your AWS account. Ergo threads
use the same tools, permission modes, plan mode, and MCP access as Codex threads, because T3 Code
runs them through the Codex runtime pointed at Bedrock.

## Set Up Amazon Ergo

1. In the AWS console, make sure your account can call `global.amazon.ergo-1.0` or
   `us.amazon.ergo-1.0` on Bedrock. An IAM user or role needs `bedrock:InvokeModel` and
   `bedrock:InvokeModelWithResponseStream` on those inference profiles.
2. Create a Bedrock API key, or use an AWS access key ID and secret access key.
3. Open **Settings → Providers**, add **Amazon Ergo**, and enter the key in **Bedrock API key**,
   or the access key pair in **AWS access key ID** and **AWS secret access key**. Add an
   **AWS session token** only for temporary credentials. If both are set, the API key is used.
4. Set **AWS region** if you do not want `us-west-2`, then enable the provider.

Until credentials are entered, Amazon Ergo shows as not configured and does not start threads. T3
Code does not check the key with AWS ahead of time, so a wrong key or missing model access shows up
as an error on the first turn.

Ergo needs the Codex runtime, version 0.172.0 or later, on the machine running the T3 Code server.
An installed Codex CLI works, and so does managed Codex from **Settings → Providers → Codex**. You
do not need to sign in to Codex.

## Models

- **Amazon Ergo** (`global.amazon.ergo-1.0`) routes requests across AWS regions worldwide.
- **Amazon Ergo (US)** (`us.amazon.ergo-1.0`) keeps inference in the US and costs about 10% more.

**Reasoning** offers Low through Max. Medium is the default.

Ergo reads text only, so leave images out of Ergo turns. Web search is turned off for Ergo.
