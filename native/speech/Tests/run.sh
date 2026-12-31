#!/bin/bash
set -eu
cd "$(dirname "$0")/../../.."
sources=native/speech/Sources/SpeechServer
mkdir -p build/speech-tests
swiftc -parse-as-library "$sources"/{CaptureDictation,DictationServer,DictationVocabulary,LegacyDictation,Microphone,ModernDictation,DictationAudioConverter}.swift \
    native/speech/Tests/Contracts.swift -o build/speech-tests/contracts
build/speech-tests/contracts
