package com.jejari.chat;

import java.time.Duration;
import java.util.List;

import tools.jackson.databind.JsonNode;

/** 대화 모델 호출 (테스트에서는 가짜로 바꿉니다). 메시지·도구 정의는 OpenAI 호환 JSON입니다. */
public interface ChatModel {

	/** 모델이 한 번 답한 결과. 도구를 부르면 toolCalls가 채워지고 content는 비어 있을 수 있다 */
	record Reply(String content, List<ToolCall> toolCalls, JsonNode rawMessage) {
		public boolean wantsTools() {
			return toolCalls != null && !toolCalls.isEmpty();
		}
	}

	record ToolCall(String id, String name, String argumentsJson) {
	}

	/**
	 * 한 번 부른다. timeout 안에 답이 없으면 실패(BusinessException)로 끝낸다. 질문 하나의 전체 마감은
	 * {@link ChatService}가 나눠 준다 (한 번 최대 {@link ChatService#MAX_CALL}, 남은 시간이 그보다 적으면 남은 시간만큼)
	 */
	Reply complete(List<JsonNode> messages, List<JsonNode> tools, Duration timeout);

	/** 키가 없으면 false: 챗봇을 끈 상태 */
	boolean enabled();
}
