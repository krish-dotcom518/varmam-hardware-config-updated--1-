import os
import numpy as np
import joblib

from flask import Flask, request, jsonify
from flask_cors import CORS
from tensorflow.keras.models import load_model

# --------------------------------------------------
# APPLICATION CONFIGURATION
# --------------------------------------------------

app = Flask(__name__)
CORS(app)

MODELS_DIR = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "models"
)

MAX_SEQ_LENGTH = 6

# Independent sensor history for every session
session_histories = {}

# --------------------------------------------------
# LOAD MACHINE LEARNING MODELS
# --------------------------------------------------

print("\nLoading Machine Learning Models...")

mlp_model = None
mlp_scaler = None
state_encoder_mlp = None

lstm_model = None
lstm_scaler = None
state_encoder_lstm = None


# Load MLP
try:
    mlp_model = joblib.load(
        os.path.join(MODELS_DIR, "weight_prediction_mlp.pkl")
    )

    mlp_scaler = joblib.load(
        os.path.join(MODELS_DIR, "mlp_scaler.pkl")
    )

    state_encoder_mlp = joblib.load(
        os.path.join(MODELS_DIR, "state_encoder_mlp.pkl")
    )

    print("MLP model loaded successfully.")

except Exception as e:
    print("MLP loading error:", str(e))


# Load LSTM
try:
    lstm_model = load_model(
        os.path.join(
            MODELS_DIR,
            "hysteresis_compensation_lstm.keras"
        )
    )

    lstm_scaler = joblib.load(
        os.path.join(MODELS_DIR, "hysteresis_scaler.pkl")
    )

    state_encoder_lstm = joblib.load(
        os.path.join(MODELS_DIR, "state_encoder_lstm.pkl")
    )

    print("LSTM model loaded successfully.")

except Exception as e:
    print("LSTM loading error:", str(e))


print("\nModel Initialization Completed.\n")


# --------------------------------------------------
# FEATURE EXTRACTION
# --------------------------------------------------

def compute_features(matrix, state_label):

    matrix_arr = np.asarray(matrix, dtype=float)

    g_mean = float(np.mean(matrix_arr))
    g_max = float(np.max(matrix_arr))
    g_min = float(np.min(matrix_arr))
    g_std = float(np.std(matrix_arr))
    g_sum = float(np.sum(matrix_arr))

    active_pixel_count = int(
        np.sum(matrix_arr > 5.0)
    )

    active_ratio = float(
        active_pixel_count / 64.0
    )

    state_lbl = str(state_label or "no_load_1s")

    try:
        state_encoded_mlp = int(
            state_encoder_mlp.transform([state_lbl])[0]
        ) if state_encoder_mlp is not None else 0

    except Exception:
        state_encoded_mlp = 0

    try:
        state_encoded_lstm = int(
            state_encoder_lstm.transform([state_lbl])[0]
        ) if state_encoder_lstm is not None else 0

    except Exception:
        state_encoded_lstm = 0

    return {
        "g_mean": g_mean,
        "g_max": g_max,
        "g_min": g_min,
        "g_std": g_std,
        "g_sum": g_sum,
        "active_pixel_count": active_pixel_count,
        "active_ratio": active_ratio,
        "state_encoded_mlp": state_encoded_mlp,
        "state_encoded_lstm": state_encoded_lstm
    }


# --------------------------------------------------
# HEALTH CHECK
# --------------------------------------------------

@app.route("/", methods=["GET"])
def health_check():

    return jsonify({
        "status": "online",
        "mlp_ready": mlp_model is not None,
        "lstm_ready": lstm_model is not None
    })


# --------------------------------------------------
# MAIN PREDICTION API
# --------------------------------------------------

@app.route("/predict", methods=["POST"])
def predict():

    data = request.get_json(silent=True) or {}

    matrix = data.get("matrix")

    delta_t = data.get("delta_t", 0.2)

    state_label = data.get(
        "state_label",
        "no_load_1s"
    )

    session_id = data.get(
        "sessionId",
        "default"
    )

    # ----------------------------------------------
    # INPUT VALIDATION
    # ----------------------------------------------

    if matrix is None:

        return jsonify({
            "error": "Sensor matrix is missing."
        }), 400

    try:

        matrix = np.asarray(
            matrix,
            dtype=float
        )

        if matrix.shape != (64,):

            return jsonify({
                "error": "Expected exactly 64 sensor values."
            }), 400

        if not np.all(np.isfinite(matrix)):

            return jsonify({
                "error": "Sensor values must be finite numbers."
            }), 400

        delta_t = float(delta_t)

        if not np.isfinite(delta_t) or delta_t <= 0:

            return jsonify({
                "error": "delta_t must be a positive finite number."
            }), 400

    except (ValueError, TypeError):

        return jsonify({
            "error": "Invalid sensor input."
        }), 400

    # ----------------------------------------------
    # FEATURE EXTRACTION
    # ----------------------------------------------

    feats = compute_features(
        matrix,
        state_label
    )

    # ----------------------------------------------
    # MLP WEIGHT PREDICTION
    # ----------------------------------------------

    predicted_weight = 0.0

    if mlp_model is not None and mlp_scaler is not None:

        try:

            mlp_features = (

                list(matrix) +

                [
                    feats["active_pixel_count"],
                    feats["active_ratio"],
                    feats["state_encoded_mlp"],
                    feats["g_mean"],
                    feats["g_max"],
                    feats["g_min"],
                    feats["g_std"],
                    feats["g_sum"]
                ]

            )

            mlp_features = np.asarray(
                mlp_features,
                dtype=float
            ).reshape(1, -1)

            scaled_mlp = mlp_scaler.transform(
                mlp_features
            )

            mlp_pred = mlp_model.predict(
                scaled_mlp
            )

            predicted_weight = float(
                np.asarray(mlp_pred).flatten()[0]
            )

            if not np.isfinite(predicted_weight):

                raise ValueError(
                    "MLP returned a non-finite prediction."
                )

            predicted_weight = max(
                0.0,
                predicted_weight
            )

        except Exception as e:

            print("MLP prediction error:", str(e))

            return jsonify({
                "error": "MLP prediction failed.",
                "details": str(e)
            }), 500

    # ----------------------------------------------
    # LSTM FORCE PREDICTION
    # ----------------------------------------------

    predicted_force = 0.0

    if lstm_model is not None and lstm_scaler is not None:

        try:

            # Build current feature vector.
            # IMPORTANT: Maintain the same feature order
            # used during LSTM training.

            lstm_step_features = (

                list(matrix) +

                [
                    delta_t,
                    feats["state_encoded_lstm"],
                    feats["active_pixel_count"],
                    feats["active_ratio"],
                    feats["g_mean"],
                    feats["g_max"],
                    feats["g_min"],
                    feats["g_std"],
                    feats["g_sum"]
                ]

            )

            lstm_step_features = np.asarray(
                lstm_step_features,
                dtype=float
            )

            # --------------------------------------
            # SESSION HISTORY
            # --------------------------------------

            if session_id not in session_histories:

                session_histories[session_id] = []

            history = session_histories[session_id]

            # Store current sensor reading
            history.append(
                lstm_step_features.tolist()
            )

            # Retain only the latest 6 readings
            if len(history) > MAX_SEQ_LENGTH:

                history.pop(0)

            # --------------------------------------
            # SEQUENCE PREPARATION
            # --------------------------------------

            padded_seq = list(history)

            # Repeat earliest available reading
            # until sequence length becomes 6

            while len(padded_seq) < MAX_SEQ_LENGTH:

                padded_seq.insert(
                    0,
                    padded_seq[0].copy()
                )

            padded_seq = np.asarray(
                padded_seq,
                dtype=float
            )

            # --------------------------------------
            # FEATURE SCALING
            # --------------------------------------

            scaled_seq = lstm_scaler.transform(
                padded_seq
            )

            # Expected shape:
            # (1, 6, 73)

            input_seq = np.expand_dims(
                scaled_seq,
                axis=0
            )

            # --------------------------------------
            # LSTM INFERENCE
            # --------------------------------------

            lstm_pred = lstm_model.predict(
                input_seq,
                verbose=0
            )

            predicted_force = float(
                np.asarray(lstm_pred).flatten()[0]
            )

            if not np.isfinite(predicted_force):

                raise ValueError(
                    "LSTM returned a non-finite prediction."
                )

            # Prevent negative force predictions
            predicted_force = max(
                0.0,
                predicted_force
            )

            # --------------------------------------
            # DEBUG INFORMATION
            # --------------------------------------

            print("\n========== LSTM DEBUG ==========")

            print("Session ID:", session_id)

            print("Sensor Mean:", feats["g_mean"])

            print("Sensor Maximum:", feats["g_max"])

            print("Sensor Minimum:", feats["g_min"])

            print("Active Pixels:", feats["active_pixel_count"])

            print("Sequence Length:", len(history))

            print("Input Shape:", input_seq.shape)

            print("Predicted Force:", predicted_force)

            print("================================\n")

        except Exception as e:

            print("LSTM prediction error:", str(e))

            return jsonify({
                "error": "LSTM prediction failed.",
                "details": str(e)
            }), 500

    # ----------------------------------------------
    # FINAL RESPONSE
    # ----------------------------------------------

    return jsonify({

        "predicted_weight": predicted_weight,

        "predicted_force": predicted_force,

        "sensor_features": {

            "mean": feats["g_mean"],

            "maximum": feats["g_max"],

            "minimum": feats["g_min"],

            "standard_deviation": feats["g_std"],

            "active_pixels": feats["active_pixel_count"],

            "active_ratio": feats["active_ratio"]

        },

        "session_id": session_id,

        "sequence_length": len(
            session_histories.get(session_id, [])
        )

    })


# --------------------------------------------------
# CLEAR SESSION HISTORY
# --------------------------------------------------

@app.route(
    "/clear-session/<session_id>",
    methods=["POST"]
)

def clear_session(session_id):

    if session_id in session_histories:

        del session_histories[session_id]

        return jsonify({

            "success": True,

            "message": f"Session {session_id} cleared."

        })

    return jsonify({

        "success": False,

        "message": "Session not found."

    }), 404


# --------------------------------------------------
# SERVER STARTUP
# --------------------------------------------------

if __name__ == "__main__":

    print("Starting Varmam Therapy ML Prediction Server...")

    app.run(

        host="0.0.0.0",

        port=5001,

        debug=False

    )