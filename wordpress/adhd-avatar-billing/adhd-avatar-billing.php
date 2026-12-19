<?php
/**
 * Plugin Name: ADHD Tools Daily Avatar Billing
 * Description: Authenticates Autochat and manages the existing avatar session ledger.
 * Version: 1.0.0
 */

namespace ADHDToolsDaily\AvatarBilling;

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

const SESSION_LEASE_SECONDS = 330;
const MAX_UNCONFIRMED_SECONDS = 60;

add_action( 'rest_api_init', __NAMESPACE__ . '\\register_routes', 30 );

function register_routes() {
	$routes = array(
		'/verify_token'      => 'wallet_status',
		'/minutes_remaining' => 'wallet_status',
		'/expire_token'      => 'wallet_status',
		'/set_minutes'       => 'reject_balance_edit',
		'/session_start'     => 'start_session',
		'/session_heartbeat' => 'update_session',
		'/session_end'       => 'update_session',
	);
	foreach ( $routes as $path => $callback ) {
		register_rest_route(
			'adhd/v1',
			$path,
			array(
				'methods'             => 'POST',
				'callback'            => __NAMESPACE__ . '\\' . $callback,
				'permission_callback' => __NAMESPACE__ . '\\authorize',
			),
			true
		);
	}
}

function authorize( $request ) {
	$secret = defined( 'ADHD_BILLING_API_BEARER' ) ? trim( ADHD_BILLING_API_BEARER ) : '';
	if ( strlen( $secret ) < 32 ) {
		return new \WP_Error( 'billing_unconfigured', 'Avatar billing is unavailable.', array( 'status' => 503 ) );
	}
	if ( ! preg_match( '/^Bearer ([^\\s]+)$/iD', $request->get_header( 'authorization' ), $matches )
		|| ! hash_equals( $secret, $matches[1] ) ) {
		return new \WP_Error( 'invalid_auth', 'Invalid billing credentials.', array( 'status' => 401 ) );
	}
	return true;
}

function reject_balance_edit() {
	return new \WP_Error( 'balance_edit_disabled', 'Avatar time is managed by purchases and sessions.', array( 'status' => 410 ) );
}

function read_field( $request, $key, $limit ) {
	$body = $request->get_json_params();
	$value = $body[ $key ] ?? '';
	return is_string( $value ) && strlen( $value ) <= $limit ? trim( $value ) : '';
}

function query_or_fail( $query ) {
	global $wpdb;
	if ( false === $wpdb->query( $query ) ) {
		throw new \RuntimeException( 'Avatar database query failed.' );
	}
}

function get_row_or_fail( $query ) {
	global $wpdb;
	$row = $wpdb->get_row( $query );
	if ( $wpdb->last_error ) {
		throw new \RuntimeException( 'Avatar database read failed.' );
	}
	return $row;
}

function billing_unavailable() {
	return new \WP_Error( 'billing_unavailable', 'Avatar billing is temporarily unavailable.', array( 'status' => 503 ) );
}

function with_wallet( $request, $operation ) {
	global $wpdb;
	$token = read_field( $request, 'token', 255 );
	if ( '' === $token ) {
		return new \WP_Error( 'missing_token', 'A purchase token is required.', array( 'status' => 400 ) );
	}

	$tokens = $wpdb->prefix . 'adhd_tokens';
	$ledger = $wpdb->prefix . 'adhd_avatar_ledger';
	$sessions = $wpdb->prefix . 'adhd_avatar_sessions';
	$previous_errors = $wpdb->suppress_errors();
	$transaction = false;
	try {
		$engine_count = $wpdb->get_var(
			$wpdb->prepare(
				"SELECT COUNT(*) FROM information_schema.TABLES
				 WHERE TABLE_SCHEMA = DATABASE() AND ENGINE = 'InnoDB'
				 AND TABLE_NAME IN (%s, %s, %s)",
				$tokens, $ledger, $sessions
			)
		);
		if ( 3 !== (int) $engine_count ) {
			return billing_unavailable();
		}

		query_or_fail( 'START TRANSACTION' );
		$transaction = true;
		$wallet = get_row_or_fail(
			$wpdb->prepare(
				"SELECT id, token, remaining_minutes FROM $tokens WHERE token = %s FOR UPDATE",
				$token
			)
		);
		if ( ! $wallet || ! hash_equals( $wallet->token, $token ) ) {
			return new \WP_Error( 'invalid_token', 'Purchase link is invalid.', array( 'status' => 404 ) );
		}
		$usage = get_row_or_fail(
			$wpdb->prepare(
				"SELECT total_granted_seconds, consumed_seconds, legacy_minutes_snapshot
				 FROM $ledger WHERE token_id = %d",
				$wallet->id
			)
		);
		$wallet->consumed = (int) ( $usage->consumed_seconds ?? 0 );
		$minutes = max( 0, (int) $wallet->remaining_minutes );
		$delta = $minutes - (int) ( $usage->legacy_minutes_snapshot ?? 0 );
		$wallet->granted = max( $wallet->consumed, (int) ( $usage->total_granted_seconds ?? 0 ) + $delta * 60 );
		$wallet->remaining = $wallet->granted - $wallet->consumed;

		$result = $operation( $wallet );
		if ( ! is_wp_error( $result ) ) {
			query_or_fail( 'COMMIT' );
			$transaction = false;
		}
		return $result;
	} catch ( \RuntimeException $error ) {
		return billing_unavailable();
	} finally {
		if ( $transaction ) {
			$wpdb->query( 'ROLLBACK' );
		}
		$wpdb->suppress_errors( $previous_errors );
	}
}

function wallet_response( $wallet, $active = false ) {
	return array(
		'success'           => true,
		'valid'             => $wallet->remaining > 0,
		'active'            => $active,
		'expired'           => 0 === $wallet->remaining,
		'remaining_seconds' => $wallet->remaining,
		'remaining_minutes' => (int) ceil( $wallet->remaining / 60 ),
	);
}

function wallet_status( $request ) {
	return with_wallet( $request, __NAMESPACE__ . '\\wallet_response' );
}

function start_session( $request ) {
	$provider_id = read_field( $request, 'provider_session_id', 191 );
	$client_id = read_field( $request, 'client_session_id', 96 );
	if ( '' === $provider_id ) {
		return new \WP_Error( 'missing_provider_session', 'A provider session is required.', array( 'status' => 400 ) );
	}

	return with_wallet( $request, static function ( $wallet ) use ( $provider_id, $client_id ) {
		global $wpdb;
		$sessions = $wpdb->prefix . 'adhd_avatar_sessions';
		if ( 0 === $wallet->remaining ) {
			return new \WP_Error( 'expired_token', 'No time remains on this purchase.', array( 'status' => 409 ) );
		}

		$now = time();
		// The provider caps rooms at five minutes. End abandoned local leases after that limit.
		query_or_fail(
			$wpdb->prepare(
				"UPDATE $sessions SET status = 'ended', ended_at = %d
				 WHERE token_id = %d AND status = 'active' AND started_at <= %d",
				$now, $wallet->id, $now - SESSION_LEASE_SECONDS
			)
		);
		$current = get_row_or_fail(
			$wpdb->prepare(
				"SELECT session_id, provider_session_id, client_session_id
				 FROM $sessions WHERE token_id = %d AND status = 'active' LIMIT 1",
				$wallet->id
			)
		);
		if ( $current ) {
			if ( $current->provider_session_id === $provider_id && $current->client_session_id === $client_id ) {
				return wallet_response( $wallet, true ) + array( 'session_id' => $current->session_id );
			}
			return new \WP_Error( 'session_active', 'Another avatar session is already open.', array( 'status' => 409 ) );
		}

		$session_id = 'adhd_' . wp_generate_password( 48, false );
		if ( false === $wpdb->insert(
			$sessions,
			array(
				'session_id'          => $session_id,
				'token_id'            => $wallet->id,
				'provider_session_id' => $provider_id,
				'client_session_id'   => $client_id,
				'status'              => 'active',
				'started_at'          => $now,
			)
		) ) {
			throw new \RuntimeException( 'Could not insert the avatar session.' );
		}
		return wallet_response( $wallet, true ) + array( 'session_id' => $session_id );
	} );
}

function consume_seconds( $wallet, $seconds ) {
	global $wpdb;
	$tokens = $wpdb->prefix . 'adhd_tokens';
	$ledger = $wpdb->prefix . 'adhd_avatar_ledger';
	$wallet->remaining -= $seconds;
	$wallet->consumed += $seconds;
	$minutes = (int) ceil( $wallet->remaining / 60 );

	query_or_fail(
		$wpdb->prepare(
			"INSERT INTO $ledger (token_id, total_granted_seconds, consumed_seconds, legacy_minutes_snapshot)
			 VALUES (%d, %d, %d, %d) ON DUPLICATE KEY UPDATE
			 total_granted_seconds = %d, consumed_seconds = %d, legacy_minutes_snapshot = %d",
			$wallet->id, $wallet->granted, $wallet->consumed, $minutes,
			$wallet->granted, $wallet->consumed, $minutes
		)
	);
	query_or_fail(
		$wpdb->prepare( "UPDATE $tokens SET remaining_minutes = %d WHERE id = %d", $minutes, $wallet->id )
	);
}

function update_session( $request ) {
	$session_id = read_field( $request, 'session_id', 96 );
	if ( '' === $session_id ) {
		return new \WP_Error( 'missing_session', 'A billing session is required.', array( 'status' => 400 ) );
	}

	$ending = '/adhd/v1/session_end' === $request->get_route();
	return with_wallet( $request, static function ( $wallet ) use ( $session_id, $ending ) {
		global $wpdb;
		$sessions = $wpdb->prefix . 'adhd_avatar_sessions';
		$session = get_row_or_fail(
			$wpdb->prepare( "SELECT * FROM $sessions WHERE session_id = %s AND token_id = %d", $session_id, $wallet->id )
		);
		if ( ! $session || ! hash_equals( $session->session_id, $session_id ) ) {
			return new \WP_Error( 'invalid_session', 'Billing session not found.', array( 'status' => 404 ) );
		}

		$active = 'active' === $session->status;
		if ( $active ) {
			$last_heartbeat = (int) $session->last_heartbeat_at;
			$now = max( $last_heartbeat, time() );
			$age = $now - (int) $session->started_at;
			// The first heartbeat comes after connection. A failed startup consumes no wallet time.
			$elapsed = $last_heartbeat > 0 && $age < SESSION_LEASE_SECONDS ? $now - $last_heartbeat : 0;
			$seconds = min( $elapsed, MAX_UNCONFIRMED_SECONDS, $wallet->remaining );
			consume_seconds( $wallet, $seconds );

			$active = ! $ending && $wallet->remaining > 0 && $age < SESSION_LEASE_SECONDS;
			$status = $active ? 'active' : ( $wallet->remaining > 0 ? 'ended' : 'expired' );
			query_or_fail(
				$wpdb->prepare(
					"UPDATE $sessions SET consumed_seconds = consumed_seconds + %d,
					 last_heartbeat_at = %d, status = %s, ended_at = %d WHERE id = %d",
					$seconds, $now, $status, $active ? 0 : $now, $session->id
				)
			);
		}

		$response = wallet_response( $wallet, $active );
		if ( $ending ) {
			$response['provider_session_id'] = $session->provider_session_id;
		}
		return $response;
	} );
}
