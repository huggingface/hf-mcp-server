"""Run the public SageMaker planner independently of the caller's Hub and AWS logins."""

import argparse
import os
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()

    with tempfile.TemporaryDirectory() as home:
        for key in list(os.environ):
            if key.startswith(("HF_", "AWS_", "HUGGING_FACE_")):
                del os.environ[key]
        os.environ.update(
            HF_HOME=home,
            HF_HUB_DISABLE_IMPLICIT_TOKEN="1",
            AWS_EC2_METADATA_DISABLED="true",
            AWS_CONFIG_FILE=os.devnull,
            AWS_SHARED_CREDENTIALS_FILE=os.devnull,
        )

        from tools import create_server

        create_server(args.host, args.port).run(transport="streamable-http")


if __name__ == "__main__":
    main()
